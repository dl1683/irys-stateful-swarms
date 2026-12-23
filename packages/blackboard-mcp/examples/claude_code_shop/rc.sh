# Shell used for the recording: a plain prompt, and Claude Code with only this folder's blackboard server.
# Set CLAUDE_BIN if `claude` is not on your PATH.
export TERM=xterm-256color COLORTERM=truecolor BASH_SILENCE_DEPRECATION_WARNING=1
CCBIN="${CLAUDE_BIN:-claude}"
claude() { command "$CCBIN" --model sonnet --no-chrome --strict-mcp-config --mcp-config .mcp.json --allowedTools mcp__blackboard Read "$@"; }
cd "$SHOP_DIR"
PS1="\[\e[90m\]$(basename "$SHOP_DIR")\[\e[0m\] \$ "
clear
