#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""dsh-pocket 自建兼容中继：在独立 HTTPS/WSS 端口连接电脑 Pocket 并向手机提供公网入口。"""
from __future__ import annotations

import argparse
import asyncio
import hmac
import json
import logging
import re
import signal
import ssl
from pathlib import Path
from ipaddress import ip_address
from urllib.parse import urlsplit

from aiohttp import WSMsgType, web

LOG = logging.getLogger("dsh-pocket-relay")
AGENT_PATH = "/_dsh_pocket/agent"
ACME_PREFIX = "/.well-known/acme-challenge/"
MAX_BODY = 64 * 1024 * 1024
MAX_WS_MESSAGE = 32 * 1024 * 1024
MAX_PUBLIC_REQUESTS = 32
MAX_PUBLIC_REQUESTS_PER_IP = 16
MAX_AGENT_CONNECTIONS = 2 * MAX_PUBLIC_REQUESTS
HTTP_IDLE_TIMEOUT = 30
HTTP_UPLOAD_TIMEOUT = 300
WS_HANDSHAKE_TIMEOUT = 20
HOP_BY_HOP = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "trailers", "transfer-encoding", "upgrade"}
WS_HANDSHAKE_SKIP = {"host", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-accept", "sec-websocket-protocol"}


class AgentClosed(Exception):
    """电脑端中继 WebSocket 已断开。"""


class AgentTimeout(Exception):
    """等待空闲电脑连接超时。"""


def parse_host_port(value: str) -> tuple[str, int]:
    """解析监听地址字符串。

    功能：把 host:port 或纯端口拆分为绑定地址和端口。
    Args: value - 命令行传入的监听地址，如 0.0.0.0:18444。
    Returns: (host, port) 元组。
    """
    host, sep, port_text = value.rpartition(":")
    if not sep:
        host, port_text = "0.0.0.0", value
    port = int(port_text)
    if not 1 <= port <= 65535:
        raise argparse.ArgumentTypeError("端口必须在 1-65535 之间")
    return host or "0.0.0.0", port


def load_token(path: str) -> str:
    """从文件中读取接入密钥。

    功能：去掉首尾空白并检查长度，避免配置成弱口令。
    Args: path - 密钥文件路径。
    Returns: 可用的接入密钥字符串。
    """
    token = Path(path).read_text(encoding="utf-8").strip()
    if len(token) < 32 or not re.fullmatch(r"[A-Za-z0-9_-]{32,256}", token):
        raise ValueError("接入密钥文件内容无效（长度至少 32 位的 base64url 字符）")
    return token


def parse_public_url(value: str) -> tuple[str, str]:
    """规范化并验证公网入口地址。

    功能：确认使用 HTTPS、带显式端口，且不携带路径/账号。
    Args: value - 命令行 public-url。
    Returns: (规范化后的 origin, 传给 Pocket 的安全 Host authority)。
    """
    u = urlsplit(value.strip())
    if u.scheme != "https" or not u.hostname or u.port == 0 or u.username or u.password or u.query or u.fragment or u.path not in ("", "/"):
        raise ValueError("public-url 必须是 HTTPS origin，例如 https://pocket.example.com:18444")
    if ":" in u.hostname or "." not in u.hostname or u.hostname.endswith((".local", ".localhost")):
        raise ValueError("public-url 仅接受 IPv4 或普通域名")
    try:
        address = ip_address(u.hostname)
    except ValueError:
        address = None
    if address is not None and (not address.is_global or address.is_multicast):
        raise ValueError("public-url 必须使用公网地址")
    authority = f"{u.hostname}:{u.port}" if u.port not in (None, 443) else u.hostname
    return f"https://{authority}", authority


def build_forward_headers(request: web.Request, websocket: bool) -> list[list[str]]:
    """构建发往电脑 Pocket 的 HTTP 头列表。

    功能：去掉逐跳头部和原 Host；WebSocket 握手头交给电脑端 ws 客户端重新生成，
    服务端最终会把 Host 固定写成公网 authority，避免 Host 头伪造绕过 Pocket 认证。
    Args: request - aiohttp 入站请求；websocket - 是否为 WebSocket 升级请求。
    Returns: [name, value] 字符串对列表。
    """
    connection = {name.strip().lower() for value in request.headers.getall("Connection", []) for name in value.split(",")}
    skip = HOP_BY_HOP | connection | {"host", "forwarded", "cf-connecting-ip"}
    if websocket:
        skip |= WS_HANDSHAKE_SKIP
    out = []
    for raw_name, raw_value in request.raw_headers:
        name = raw_name.decode("latin-1").lower()
        if name in skip or name.startswith("x-forwarded-"):
            continue
        out.append([raw_name.decode("latin-1"), raw_value.decode("latin-1")])
    out.append(["X-Forwarded-Proto", "https"])
    if request.remote:
        out.append(["CF-Connecting-IP", request.remote])  # 复用 Pocket 的可信来源 IP 字段。
    return out


class AgentConnection:
    """一条由电脑主动建立的 WSS 长连接；每条只承载一个电话/浏览器连接。"""

    def __init__(self, ws: web.WebSocketResponse):
        """保存 WSS 引用并初始化入站消息队列。

        Args: ws - 电脑端已升级的 aiohttp WebSocketResponse。
        Returns: 无。
        """
        self.ws = ws
        self.inbox: asyncio.Queue = asyncio.Queue(maxsize=128)
        self.queued_bytes = 0
        self.closed = False

    async def send_text(self, payload: dict) -> None:
        """向电脑发送 JSON 控制消息。

        功能：序列化并发送控制帧，连接已断开则转为 AgentClosed。
        Args: payload - 可 JSON 序列化的字典。
        Returns: 无；失败抛 AgentClosed。
        """
        if self.closed or self.ws.closed:
            raise AgentClosed()
        try:
            encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
            await asyncio.wait_for(self.ws.send_str(encoded), HTTP_IDLE_TIMEOUT)
        except Exception as exc:
            self.closed = True
            raise AgentClosed() from exc

    async def send_bytes(self, payload: bytes) -> None:
        """向电脑发送二进制数据块。

        功能：流式发送请求体或 WebSocket 消息，失败转为 AgentClosed。
        Args: payload - 非空字节串。
        Returns: 无；失败抛 AgentClosed。
        """
        if not payload:
            return
        if self.closed or self.ws.closed:
            raise AgentClosed()
        try:
            await asyncio.wait_for(self.ws.send_bytes(payload), HTTP_IDLE_TIMEOUT)
        except Exception as exc:
            self.closed = True
            raise AgentClosed() from exc

    async def recv(self):
        """取电脑发来的下一条消息。

        功能：等待入站队列中的文本或二进制帧；关闭时抛 AgentClosed。
        Args: 无。
        Returns: (kind, data) 元组，kind 为 text 或 binary。
        """
        if self.closed and self.inbox.empty():
            raise AgentClosed()
        item = await self.inbox.get()
        if item is None:
            raise AgentClosed()
        self.queued_bytes -= frame_size(item[1])
        return item

    async def close(self) -> None:
        """关闭当前电脑端连接并标记不可用。"""
        self.closed = True
        if not self.ws.closed:
            try:
                await self.ws.close(drain=False)
            except Exception:
                pass


# 计算帧在中继队列中占用的字节数。
def frame_size(data: str | bytes) -> int:
    """计算入站帧的 UTF-8 字节数。

    Args: data - 文本或二进制帧。
    Returns: 帧的字节数。
    """
    return len(data.encode("utf-8")) if isinstance(data, str) else len(data)  # 使用线上编码统计。


class RelayHub:
    """维护电脑端预先建立的空闲 WSS 池，并把浏览器连接一对一交给它们。"""

    def __init__(self, token: str, acquire_timeout: float):
        """初始化中继连接池。

        Args: token - 共享接入密钥；acquire_timeout - 等待电脑端空闲连接秒数。
        Returns: 无。
        """
        self.token = token
        self.idle: dict[AgentConnection, None] = {}
        self.idle_available = asyncio.Event()
        self.acquire_timeout = acquire_timeout
        self.connections: set[AgentConnection] = set()
        self.agent_handshakes = 0
        self.public_requests = 0
        self.public_requests_by_ip: dict[str, int] = {}

    def authorized(self, header: str | None) -> bool:
        """常量时间检查 Authorization: Bearer 接入密钥。"""
        expected = ("Bearer " + self.token).encode("utf-8")
        actual = (header or "").encode("utf-8")
        return hmac.compare_digest(actual, expected)

    async def attach(self, ws: web.WebSocketResponse) -> None:
        """接收电脑端连接并转发入站帧直到关闭。

        功能：把新连接放入空闲池；持续读入消息到 AgentConnection 队列供对应代理任务消费。
        Args: ws - 已认证并升级的电脑端 WebSocketResponse。
        Returns: 连接结束后的 None。
        """
        agent = AgentConnection(ws)
        self.connections.add(agent)
        self.idle[agent] = None
        self.idle_available.set()
        try:
            async for msg in ws:
                if msg.type in (WSMsgType.TEXT, WSMsgType.BINARY):
                    size = frame_size(msg.data)
                    if agent.inbox.full() or agent.queued_bytes + size > MAX_WS_MESSAGE + 1:
                        break
                    agent.inbox.put_nowait(("text" if msg.type == WSMsgType.TEXT else "binary", msg.data))
                    agent.queued_bytes += size
                elif msg.type == WSMsgType.ERROR:
                    break
        finally:
            agent.closed = True
            self.connections.discard(agent)
            self.idle.pop(agent, None)
            if not self.idle:
                self.idle_available.clear()
            if agent.inbox.empty():
                agent.inbox.put_nowait(None)

    async def close_all(self) -> None:
        """关闭所有电脑端 WSS 连接，供服务退出或重载时快速释放。"""
        current = list(self.connections)
        self.connections.clear()
        await asyncio.gather(*(agent.close() for agent in current))

    async def acquire(self) -> AgentConnection:
        """从池中取得一个仍然活着的电脑端连接，超时抛 AgentTimeout。"""
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self.acquire_timeout
        while True:
            if self.idle:
                agent = next(iter(self.idle))
                del self.idle[agent]
                if not self.idle:
                    self.idle_available.clear()
                if not agent.closed and not agent.ws.closed:
                    return agent
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise AgentTimeout()
            try:
                await asyncio.wait_for(self.idle_available.wait(), timeout=remaining)
            except asyncio.TimeoutError as exc:
                raise AgentTimeout() from exc


# 校验请求的 Host 与配置完全一致。
def has_expected_host(request: web.Request) -> bool:
    """仅接受提供了一个 Host 且匹配配置的请求。

    Args: request - aiohttp 入站请求。
    Returns: Host 匹配时返回 True。
    """
    hosts = request.headers.getall("Host", [])  # 保留重复字段以便拒绝歧义。
    return len(hosts) == 1 and hosts[0].lower() == request.app["public_host"].lower()  # 域名按大小写不敏感比较。


# 在代理改写头部前检查浏览器来源。
def browser_origin_allowed(request: web.Request, websocket: bool) -> bool:
    """限制 API、写请求及 WebSocket 的浏览器来源。

    Args: request - 已校验 Host 的请求；websocket - 是否为 WebSocket 升级。
    Returns: 来源可信或请求无需浏览器来源检查时返回 True。
    """
    api_request = request.path == "/api" or request.path.startswith("/api/")  # 覆盖 API 入口及其子路径。
    if not websocket and not api_request and request.method in {"GET", "HEAD"}:
        return True  # 允许从普通外部链接打开登录页面。
    fetch_site = request.headers.get("Sec-Fetch-Site", "").lower()
    origins = request.headers.getall("Origin", [])
    if fetch_site == "cross-site" or len(origins) > 1:
        return False  # 拒绝跨站浏览器请求及含歧义的来源字段。
    return not origins or origins[0].lower() == request.app["public_url"].lower()  # 兼容不带 Origin 的客户端。


async def agent_handler(request: web.Request) -> web.StreamResponse:
    """处理电脑端 WSS 连接（/_dsh_pocket/agent）。

    功能：先验证 Authorization: Bearer，再建立 WSS 并送入空闲连接池。
    Args: request - aiohttp 请求。
    Returns: WebSocket 握手响应或 Host 拒绝响应。
    """
    hub: RelayHub = request.app["hub"]
    if not has_expected_host(request):
        return web.Response(status=421, text="Misdirected Request")
    credentials = request.headers.getall("Authorization", [])
    if len(credentials) != 1 or not hub.authorized(credentials[0]):
        raise web.HTTPUnauthorized(text="unauthorized")
    if len(hub.connections) + hub.agent_handshakes >= MAX_AGENT_CONNECTIONS:
        raise web.HTTPServiceUnavailable(text="agent limit reached")
    ws = web.WebSocketResponse(heartbeat=20.0, timeout=3.0, compress=False, max_msg_size=MAX_WS_MESSAGE + 2)
    hub.agent_handshakes += 1  # 握手等待期间也占用电脑端连接名额。
    try:
        await ws.prepare(request)
    finally:
        hub.agent_handshakes -= 1
    await hub.attach(ws)
    return ws


async def proxy_http(request: web.Request) -> web.StreamResponse:
    """把普通 HTTP 请求经一条空闲电脑 WSS 转发到 Pocket 并流式写回响应。

    Args: request - 已验证 Host 的 aiohttp HTTP 请求。
    Returns: aiohttp 响应对象。
    """
    hub: RelayHub = request.app["hub"]
    public_host: str = request.app["public_host"]
    if request.content_length is not None and request.content_length > MAX_BODY:
        raise web.HTTPRequestEntityTooLarge(max_size=MAX_BODY, actual_size=request.content_length)
    try:
        agent = await hub.acquire()
    except AgentTimeout:
        return web.Response(status=503, text="电脑上的 dsh-pocket 当前离线，请先在电脑打开 DSH 并开启公网访问", content_type="text/plain")
    prepared = False
    try:
        await agent.send_text({"type": "http", "method": request.method, "path": request.raw_path, "headers": build_forward_headers(request, False), "host": public_host})
        received = 0
        loop = asyncio.get_running_loop()
        deadline = loop.time() + HTTP_UPLOAD_TIMEOUT
        while True:
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise asyncio.TimeoutError()
            chunk = await asyncio.wait_for(request.content.read(65536), min(HTTP_IDLE_TIMEOUT, remaining))
            if not chunk:
                break
            received += len(chunk)
            if received > MAX_BODY:
                raise web.HTTPRequestEntityTooLarge(max_size=MAX_BODY, actual_size=received)
            await asyncio.wait_for(agent.send_bytes(chunk), max(0, deadline - loop.time()))
        await agent.send_text({"type": "http-end"})
        while True:
            kind, data = await asyncio.wait_for(agent.recv(), HTTP_IDLE_TIMEOUT)
            if kind == "binary":
                continue
            ctrl = json.loads(data)
            ctype = ctrl.get("type")
            if ctype == "error":
                return web.Response(status=502, text="无法连接电脑上的 dsh-pocket 代理", content_type="text/plain")
            if ctype == "http-response":
                break
        response = web.StreamResponse(status=int(ctrl["status"]))
        headers = ctrl.get("headers", [])
        connection = {name.strip().lower() for key, value in headers if key.lower() == "connection" for name in value.split(",")}
        for name, value in headers:
            if name.lower() in HOP_BY_HOP or name.lower() in connection:
                continue
            response.headers.add(name, value)
        # 保留同源登录表单的 Origin，同时阻止向外站发送 Referer。
        response.headers["Referrer-Policy"] = "same-origin"
        await response.prepare(request)
        prepared = True
        while True:
            kind, data = await agent.recv()
            if kind == "binary":
                await asyncio.wait_for(response.write(data), HTTP_IDLE_TIMEOUT)
                continue
            end = json.loads(data)
            if end.get("type") == "http-end":
                await asyncio.wait_for(response.write_eof(), HTTP_IDLE_TIMEOUT)
                break
            if end.get("type") == "error":
                LOG.warning("电脑端转发响应中断")
                if request.transport is not None:
                    request.transport.close()
                break
        return response
    except asyncio.TimeoutError:
        if not prepared:
            return web.Response(status=504, text="中继传输超时")
        if request.transport is not None:
            request.transport.close()
        return response
    except (AgentClosed, ConnectionError):
        if not prepared:
            return web.Response(status=502, text="电脑上的 dsh-pocket 中继连接已断开", content_type="text/plain")
        if request.transport is not None:
            request.transport.close()
        return response
    finally:
        await agent.close()


async def proxy_websocket(request: web.Request) -> web.StreamResponse:
    """把手机浏览器的 WebSocket 经电脑 WSS 转发到 Pocket 的上游 WebSocket。

    功能：等待电脑端确认上游 101 后再接受浏览器升级，随后双向转发消息帧。
    Args: request - 浏览器 WebSocket 升级请求。
    Returns: WebSocketResponse 或拒绝响应。
    """
    hub: RelayHub = request.app["hub"]
    public_host: str = request.app["public_host"]
    try:
        agent = await hub.acquire()
    except AgentTimeout:
        return web.Response(status=503, text="DSH Pocket 电脑端当前离线", content_type="text/plain")
    ws = None
    pump = None
    try:
        protocols_text = request.headers.get("Sec-WebSocket-Protocol", "")
        protocols = [p.strip() for p in protocols_text.split(",") if p.strip()]
        await agent.send_text({"type": "ws", "path": request.raw_path, "headers": build_forward_headers(request, True), "host": public_host, "protocols": protocols})
        kind, data = await asyncio.wait_for(agent.recv(), WS_HANDSHAKE_TIMEOUT)
        if kind != "text":
            raise AgentClosed()
        first = json.loads(data)
        if first.get("type") != "ws-open":
            return web.Response(status=int(first.get("status", 502)), text="上游 WebSocket 未接受连接", content_type="text/plain")
        upstream_protocol = first.get("protocol") or ""
        ws = web.WebSocketResponse(heartbeat=20.0, timeout=3.0, compress=False, max_msg_size=MAX_WS_MESSAGE, protocols=[upstream_protocol] if upstream_protocol else ())
        await ws.prepare(request)

        async def pump_browser() -> None:
            """读取浏览器 WebSocket 帧并加上类型字节转发给电脑；首字节 1=二进制、2=文本。"""
            try:
                async for msg in ws:
                    if msg.type == WSMsgType.BINARY:
                        await agent.send_bytes(b"\x01" + msg.data)
                    elif msg.type == WSMsgType.TEXT:
                        await agent.send_bytes(b"\x02" + msg.data.encode("utf-8"))
                    elif msg.type == WSMsgType.ERROR:
                        break
            except Exception:
                pass
            finally:
                try:
                    await agent.send_text({"type": "ws-client-close"})
                except Exception:
                    pass

        pump = asyncio.create_task(pump_browser())
        while True:
            kind, data = await agent.recv()
            if kind == "binary":
                if not data:
                    continue
                if data[0] == 1:
                    await asyncio.wait_for(ws.send_bytes(data[1:]), HTTP_IDLE_TIMEOUT)
                elif data[0] == 2:
                    await asyncio.wait_for(ws.send_str(data[1:].decode("utf-8")), HTTP_IDLE_TIMEOUT)
            else:
                ctrl = json.loads(data)
                if ctrl.get("type") in ("ws-close", "ws-upstream-close", "error"):
                    await ws.close()
                    break
        return ws
    except asyncio.TimeoutError:
        if ws is None:
            return web.Response(status=504, text="中继等待电脑响应超时")
        await ws.close(drain=False)
        return ws
    except (AgentClosed, ConnectionError):
        if ws is None:
            return web.Response(status=502, text="电脑上的 dsh-pocket 中继连接已断开", content_type="text/plain")
        await ws.close()
        return ws
    finally:
        if pump is not None:
            pump.cancel()
            await asyncio.gather(pump, return_exceptions=True)
        await agent.close()


async def public_handler(request: web.Request) -> web.StreamResponse:
    """处理 18444 端口的手机/浏览器入口。

    功能：只接受 Host 等于公网 authority 的请求；WebSocket 升级与非 WebSocket 分流。
    Args: request - aiohttp 请求。
    Returns: 响应。
    """
    if not has_expected_host(request):
        return web.Response(status=421, text="Misdirected Request")
    websocket = request.headers.get("Upgrade", "").lower() == "websocket"
    if not browser_origin_allowed(request, websocket):
        raise web.HTTPForbidden(text="cross-origin request denied")
    hub: RelayHub = request.app["hub"]
    if hub.public_requests >= MAX_PUBLIC_REQUESTS:
        raise web.HTTPServiceUnavailable(text="relay busy")
    peer = request.remote or ""  # 只使用直接 TCP 对端地址，不采信浏览器转发头。
    peer_requests = hub.public_requests_by_ip.get(peer, 0)
    if peer_requests >= MAX_PUBLIC_REQUESTS_PER_IP:
        raise web.HTTPTooManyRequests(text="too many concurrent connections")
    hub.public_requests += 1
    hub.public_requests_by_ip[peer] = peer_requests + 1
    try:
        if websocket:
            return await proxy_websocket(request)
        return await proxy_http(request)
    finally:
        hub.public_requests -= 1
        remaining = hub.public_requests_by_ip[peer] - 1
        if remaining:
            hub.public_requests_by_ip[peer] = remaining
        else:
            del hub.public_requests_by_ip[peer]


async def acme_challenge(request: web.Request) -> web.StreamResponse:
    """在 80 端口提供 Certbot webroot 写入的 HTTP-01 校验文件。"""
    name = request.match_info.get("name", "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{22,256}", name):
        raise web.HTTPNotFound()
    target = Path(request.app["acme_root"]) / ".well-known" / "acme-challenge" / name
    if target.is_symlink() or not target.is_file():
        raise web.HTTPNotFound()
    try:
        with target.open("rb") as challenge_file:
            payload = challenge_file.read(513)
    except OSError as exc:
        raise web.HTTPNotFound() from exc
    if not payload or len(payload) > 512:
        raise web.HTTPNotFound()
    return web.Response(body=payload, content_type="text/plain", headers={"Cache-Control": "no-store"})


def build_https_app(hub: RelayHub, public_url: str, public_host: str) -> web.Application:
    """创建独立端口上的 aiohttp 应用。"""
    app = web.Application(client_max_size=MAX_BODY, handler_args={"auto_decompress": False})
    app["hub"] = hub
    app["public_host"] = public_host
    app["public_url"] = public_url
    app.router.add_get(AGENT_PATH, agent_handler)
    app.router.add_route("*", "/{tail:.*}", public_handler)
    return app


# 创建只提供 HTTP-01 校验文件的应用。
def build_http_app(acme_root: str) -> web.Application:
    """创建 HTTP-01 文件入口。

    Args: acme_root - Certbot webroot 目录。
    Returns: 仅注册了 ACME 路由的 aiohttp 应用。
    """
    app = web.Application()
    app["acme_root"] = acme_root
    app.router.add_get(ACME_PREFIX + "{name}", acme_challenge)
    return app


async def run_relay(args: argparse.Namespace) -> None:
    """启动 HTTPS 中继端口与可选 HTTP-01 端口，并等待退出信号。"""
    token = load_token(args.token_file)
    public_url, public_host = parse_public_url(args.public_url)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.minimum_version = ssl.TLSVersion.TLSv1_2
    tls.load_cert_chain(certfile=args.cert, keyfile=args.key)
    tls.set_alpn_protocols(["http/1.1"])
    listen_host, listen_port = parse_host_port(args.listen)
    hub = RelayHub(token, args.acquire_timeout)
    https_app = build_https_app(hub, public_url, public_host)
    runner = web.AppRunner(https_app, access_log=None, handler_cancellation=True)
    await runner.setup()
    site = web.TCPSite(runner, listen_host, listen_port, ssl_context=tls)
    await site.start()
    runner_http = None
    if args.http_listen:
        http_host, http_port = parse_host_port(args.http_listen)
        http_app = build_http_app(args.acme_root)
        runner_http = web.AppRunner(http_app, access_log=None, handler_cancellation=True)
        await runner_http.setup()
        await web.TCPSite(runner_http, http_host, http_port).start()
    LOG.info("dsh-pocket relay listening on %s:%d, public=%s, http80=%s", listen_host, listen_port, public_url, bool(runner_http))
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, stop.set)
        except NotImplementedError:
            pass
    try:
        await stop.wait()
    finally:
        await hub.close_all()
        if runner_http is not None:
            await runner_http.cleanup()
        await runner.cleanup()


def main() -> None:
    """命令行入口：解析配置并启动中继。"""
    parser = argparse.ArgumentParser(description="dsh-pocket self-hosted relay")
    parser.add_argument("--listen", default="0.0.0.0:18444", help="HTTPS/WSS 监听地址（0.0.0.0:18444）")
    parser.add_argument("--http-listen", default="", help="HTTP-01 监听地址，例如 0.0.0.0:80，默认禁用")
    parser.add_argument("--acme-only", action="store_true", help="首次签发证书时只启动 HTTP-01 入口")
    parser.add_argument("--public-url", help="手机访问的 HTTPS origin，例如 https://203.0.113.10:18444")
    parser.add_argument("--cert", help="TLS 证书 PEM（叶子证书+中间证书）")
    parser.add_argument("--key", help="TLS 私钥 PEM")
    parser.add_argument("--token-file", help="电脑端接入密钥文件（只读）")
    parser.add_argument("--acme-root", default="/var/www/dsh-pocket-acme", help="Certbot webroot 目录")
    parser.add_argument("--acquire-timeout", type=float, default=6.0, help="等待电脑端空闲 WSS 的秒数")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    if args.acme_only:
        if not args.http_listen:
            parser.error("--acme-only 需要指定 --http-listen")
        host, port = parse_host_port(args.http_listen)  # 证书首次签发时只监听校验入口。
        web.run_app(build_http_app(args.acme_root), host=host, port=port, access_log=None, handler_cancellation=True)
        return
    if not all((args.public_url, args.cert, args.key, args.token_file)):
        parser.error("运行 HTTPS 中继需要 --public-url、--cert、--key 和 --token-file")
    asyncio.run(run_relay(args))


if __name__ == "__main__":
    main()
