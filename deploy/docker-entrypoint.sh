#!/bin/sh
set -eu

if [ -n "${ACX_AGENT_HTTP_TOKEN:-}" ] && [ -n "${ACX_AGENT_HTTP_TOKEN_FILE:-}" ]; then
  echo 'acx-agent-http: set only one of ACX_AGENT_HTTP_TOKEN or ACX_AGENT_HTTP_TOKEN_FILE' >&2
  exit 1
fi

if [ -n "${ACX_AGENT_HTTP_TOKEN_FILE:-}" ]; then
  if [ ! -r "$ACX_AGENT_HTTP_TOKEN_FILE" ]; then
    echo 'acx-agent-http: token file is not readable' >&2
    exit 1
  fi
  ACX_AGENT_HTTP_TOKEN=$(sed -e 's/[[:space:]]*$//' "$ACX_AGENT_HTTP_TOKEN_FILE")
  export ACX_AGENT_HTTP_TOKEN
fi

if [ -z "${ACX_AGENT_HTTP_TOKEN:-}" ]; then
  echo 'acx-agent-http: ACX_AGENT_HTTP_TOKEN is required' >&2
  exit 1
fi

exec "$@"
