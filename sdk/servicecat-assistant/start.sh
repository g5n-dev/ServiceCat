#!/bin/bash
# Foreground only. Never pass a pairing, a prompt, or a key on this command line.
set +x
set +a
set -euo pipefail
umask 077
if (( $# > 1 )) || [[ $# == 1 && ${1:-} != --reset ]]; then
  printf '%s\n' '用法: bash start.sh [--reset]' >&2
  exit 2
fi
read -r group foreground < <(ps -o pgid= -o tpgid= -p "$$") || exit 1
if [[ ! -t 0 || ! -t 1 || ! -t 2 || $group != "$foreground" ]]; then
  printf '%s\n' '请在本人使用的交互终端中启动。禁止管道、重定向或后台调用。' >&2
  exit 2
fi
if [[ ${HOME:-} != /* ]]; then
  printf '%s\n' '需要绝对路径形式的个人主目录。' >&2
  exit 2
fi
unset CDPATH
plugin=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
node_bin=$(type -P node) || { printf '%s\n' '请安装 Node.js 22.16 或更高版本。' >&2; exit 1; }
claude_bin=$(type -P claude) || { printf '%s\n' '请安装官方 Claude Code。' >&2; exit 1; }
profile="$HOME/.config/servicecat-claude"
clean=(/usr/bin/env -i "HOME=$HOME" "PATH=$PATH" "LANG=${LANG:-en_US.UTF-8}" "TERM=${TERM:-xterm-256color}")
setup=("${clean[@]}" "$node_bin" "$plugin/profile.mjs")
state=$("${setup[@]}" check)
if [[ $state == missing || ${1:-} == --reset ]]; then
  printf '%s\n' '仅供本人在 Claude Code 中交互使用。密钥将明文保存在独立、仅本人可读写的 settings.json。' >&2
  printf '配置文件 %s/settings.json\n' "$profile" >&2
  unset servicecat_input
  # Bash 3 can issue the prompt before read -s flips the terminal mode.
  # Set it before rendering anything that asks for input, even on a fast paste.
  terminal_state=$(stty -g)
  trap 'stty "$terminal_state"' EXIT
  trap 'exit 130' INT TERM HUP
  stty -echo
  printf '%s' '本人阿里云 Token Plan API Key（隐藏输入）> ' >&2
  IFS= read -r servicecat_input || exit 1
  stty "$terminal_state"
  trap - EXIT INT TERM HUP
  printf '\n' >&2
  # Both sides of this pipe are local. The secret never becomes a command
  # argument, an exported shell variable or part of a generated shell command.
  builtin printf '%s' "$servicecat_input" | "${setup[@]}" save
  unset servicecat_input
fi
cd -- "$profile/workspace"
printf '%s\n' '请在 Claude Code 中手动粘贴工作台提供的 /servicecat:configure 命令。'
exec "${clean[@]}" "CLAUDE_CONFIG_DIR=$profile" \
  "SERVICECAT_TRUSTED_ORIGIN=${SERVICECAT_TRUSTED_ORIGIN:-}" \
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
  "$claude_bin" --setting-sources user --tools 'Skill,ToolSearch' --plugin-dir "$plugin"
