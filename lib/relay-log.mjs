// dsh-pocket 自建 WSS 中继的本机诊断日志（只记元数据，不记密码/Cookie/正文）。
// 启用后写入 DSH 配置目录，可用 DSH_POCKET_RELAY_LOG_DIR 覆盖。
// JSONL：每行一个事件，ts 为带本地时区的时间，t 为毫秒时间戳，session 为一次 relay 启动的随机标识。
import { appendFileSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { settingsPath } from './settings.mjs';

const pad2 = (n) => String(n).padStart(2, '0');

/** 带本地时区的 ISO 时间，便于对照系统时间看故障。 */
function localIso(d) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

/** 本地日期戳，用作日志文件按天分片。 */
function dateStamp(d) { return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`; }

/** 把错误整理成单行可记录的文本，移除意外出现的 Bearer/密钥样式片段并限制长度。 */
export function describeError(err, secret = '') {
  let text = String(err?.message ?? err ?? 'unknown error');
  if (secret) text = text.split(String(secret)).join('[redacted]');
  text = text.replace(/Bearer\s+[A-Za-z0-9_-]+/gi, 'Bearer [redacted]');
  text = text.replace(/([?&](?:token|key)=)[^&\s]+/gi, '$1[redacted]');
  return text.replace(/[\r\n\t]+/g, ' ').slice(0, 500);
}

/** 路径脱敏：只保留 pathname，丢弃 query/hash，避免聊天内容或令牌进入日志。 */
export function safeLogPath(value) {
  const text = String(value ?? '');
  const cut = text.search(/[?#]/);
  const path = cut >= 0 ? text.slice(0, cut) : text;
  return path.slice(0, 300) || '/';
}

/** 追加写入的 JSONL 日志器；写失败不冒泡到网络转发，避免日志影响主功能。 */
export class RelayLog {
  /**
   * 初始化一次 relay 启动的日志上下文。
   * Args: scope 文件前缀；dir 日志目录（默认 DSH 配置目录，可由环境变量覆盖）。
   * Returns: RelayLog 实例。
   */
  constructor({ scope = 'relay-client', dir } = {}) {
    this.scope = scope;
    this.dir = dir || process.env.DSH_POCKET_RELAY_LOG_DIR || join(dirname(settingsPath()), 'logs');
    this.enabled = process.env.DSH_POCKET_RELAY_LOG === '1';
    this.session = randomUUID();
    this.seq = 0;
    this.warned = false;
    this.today = '';
    this.file = null;
  }

  /** 写入一个事件：JSON.stringify 保证字段单行，最终以换行分隔。 */
  write(event, fields = {}) {
    if (!this.enabled) return;
    try {
      const now = new Date();
      const day = dateStamp(now);
      if (day !== this.today) {
        this.today = day;
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        this.file = join(this.dir, `${this.scope}-${day}.jsonl`);
      }
      const record = { ts: localIso(now), t: now.getTime(), log: 'dsh-pocket-relay', session: this.session, seq: ++this.seq, event, ...fields };
      appendFileSync(this.file, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
    } catch (err) {
      if (!this.warned) {
        this.warned = true;
        try { console.warn('dsh-pocket: relay log write failed — ' + (err?.message ?? err)); } catch { /* 忽略 */ }
      }
    }
  }
}
