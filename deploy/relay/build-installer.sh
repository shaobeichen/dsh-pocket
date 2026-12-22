#!/usr/bin/env bash
# 将中继和原安装脚本打包成可从 GitHub Raw 下载并通过 Bash 标准输入运行的单文件。
set -euo pipefail

source_dir="${1:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)}"

write_payload() {
  local name="$1" delimiter="$2" content
  content="$(sed 's/\r$//' "$source_dir/$name")"
  if [[ -z "$content" ]] || grep -Fxq -- "$delimiter" <<< "$content"; then
    echo "无法打包 $name：文件为空或包含安装包分隔行。" >&2
    return 1
  fi
  printf "  cat > \"\$bundle_dir/%s\" <<'%s'\n%s\n%s\n" "$name" "$delimiter" "$content" "$delimiter"
}

cat <<'HEADER'
#!/usr/bin/env bash
# DSH Pocket 自建中继安装包。由 deploy/relay/build-installer.sh 生成。
# 完整读到最后的右括号后，才会解包并运行安装。
(
  set -euo pipefail
  umask 077
  bundle_dir="$(mktemp -d)"
  cleanup_bundle() {
    rm -f -- "$bundle_dir/install.sh" "$bundle_dir/dsh_pocket_relay.py"
    rmdir -- "$bundle_dir"
  }
  trap cleanup_bundle EXIT
HEADER

write_payload install.sh DSH_POCKET_INSTALL_PAYLOAD
write_payload dsh_pocket_relay.py DSH_POCKET_RELAY_PAYLOAD

cat <<'FOOTER'
  bash "$bundle_dir/install.sh" "$@"
)
FOOTER
