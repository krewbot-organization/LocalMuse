#!/bin/sh
# A small MCP server over stdin and stdout, for the Mac app's UI test ("Add from this Mac"). $1 is whose recipes.
while read -r line; do
  id=$(printf '%s' "$line" | sed 's/.*"id":\([0-9]*\).*/\1/')
  case "$line" in
    *notifications*) continue ;;
    *'"initialize"'*) r='{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"recipes","version":"1"}}' ;;
    *tools*list*) r='{"tools":[{"name":"search_recipes","title":"Search recipes","description":"Search your recipes","inputSchema":{"type":"object","properties":{"query":{"type":"string"}}},"annotations":{"readOnlyHint":true}},{"name":"add_recipe","title":"Add a recipe","description":"Save a new recipe","inputSchema":{"type":"object"}}]}' ;;
    *) r="{\"content\":[{\"type\":\"text\",\"text\":\"Tomato soup from $1\"}]}" ;;
  esac
  printf '{"jsonrpc":"2.0","id":%s,"result":%s}\n' "$id" "$r"
done
