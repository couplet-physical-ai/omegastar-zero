# shellcheck shell=bash
# Service modules, sourced by run.sh when OMZ_E2E_SERVICE names a manifest (examples/hello-service/omz-module.json)
# whose image or binary the server can run.
# It installs the module and uses it as the admin, the member and an agent.
# Then it switches the module off and on, updates it, removes it, and checks its data stays until a purge.
# It uses run.sh's helpers and the people, keys and sessions run.sh made.

module services
SERVICE_MANIFEST=$OMZ_E2E_SERVICE
SERVICE_ID=$(jq -r .id "$SERVICE_MANIFEST")
[[ "$SERVICE_ID" == hello ]] || die "the service checks are written for the hello-service example, not $SERVICE_ID"
SERVICE_VERSION=$(jq -r .version "$SERVICE_MANIFEST")
# Installing waits up to 90 seconds for the module's health check, so these calls get more time than omz's.
modules() { OMZ_PROFILE=e2e-admin timeout 300 "$OMZERO" --json modules "$@"; }
admin_inbox_before=$(omz e2e-admin api GET /api/v1/notify/inbox | jq '[.items[] | select(.kind == "module")] | length')

# A module left over from an earlier run goes first, data and all.
if [[ "$(status_of "$ADMIN_KEY" GET "/api/v1/services/$SERVICE_ID")" == "200" ]]; then
  check "remove the module an earlier run left" modules remove "$SERVICE_ID" --purge
fi

installed=$(modules install "$SERVICE_MANIFEST")
expect "omzero modules install runs it" ".status == \"running\" and .version == \"$SERVICE_VERSION\"" "$installed"
expect "its operations are merged" '.operations == ["hello.greetings_create", "hello.greetings_list"]' "$installed"
expect "it has a schema and a role of its own" '.schema == "hello" and (.db_role | startswith("omz_svc_hello_"))' "$installed"
expect "it is listed" '[.items[] | select(.id == "hello" and .enabled)] | length == 1' "$(modules list)"
expect "/api/modules lists it as a service" '[.items[] | select(.id == "hello" and .kind == "service")] | length == 1' "$(omz e2e-admin api GET /api/modules)"
expect "/api/openapi.json has its operations" '[.paths[][]?.operationId? // empty] | index("hello.greetings_create") != null' \
  "$(json_http "$ADMIN_KEY" GET /api/openapi.json)"
expect "Access lists its permissions" '[.items[].id] | index("hello:greet") != null' "$(omz e2e-admin api GET /api/v1/access/permissions)"

expect "the public path answers anyone" '.pong and (.signed_in | not) and .secret_delivered' "$(json_http "" GET /api/v1/hello/ping)"
expect "anything else needs a sign-in" 'tostring == "401"' "$(status_of "" GET /api/v1/hello/greetings)"
expect "the UI entry is served" 'test("^200 text/javascript")' \
  "$(http "" GET /modules/hello/ui/remoteEntry.js -o /dev/null -w '%{http_code} %{content_type}' | jq -Rs .)"
expect "the member's layout has the Greetings page" '.pages | has("plugin:service.hello/greetings")' \
  "$(json_http "$MEMBER_SESSION" GET /api/v1/platform/layout/resolved)"

as_member=$(json_http "$MEMBER_SESSION" GET /api/v1/hello/greetings)
expect "the service sees the member as themselves" \
  ".caller.id == \"$MEMBER_ID\" and .caller.email == \"$MEMBER_EMAIL\" and .caller.type == \"user\" and .caller.permissions == [\"hello:read\"]" "$as_member"
greeting=$(jq -nc --arg to "$ADMIN_ID" --arg m "Hello from the member, run $RUN" '{to: $to, message: $m}')
expect "a member without hello:greet gets 403" 'tostring == "403"' "$(status_of "$MEMBER_SESSION" POST /api/v1/hello/greetings "$greeting")"
check "give the member hello:greet" omz e2e-admin api PUT "/api/v1/access/users/$MEMBER_ID/roles" \
  --data "$(jq -n --arg r "$ROLE" '{roles: ["member", $r, "hello:greet"]}')"
sent=$(json_http "$MEMBER_SESSION" POST /api/v1/hello/greetings "$greeting")
expect "then the member greets the admin" ".from_id == \"$MEMBER_ID\" and .to_id == \"$ADMIN_ID\"" "$sent"
expect "the admin gets a notification" "[.items[] | select(.kind == \"module\")] | length > $admin_inbox_before" \
  "$(omz e2e-admin api GET /api/v1/notify/inbox)"

as_key=$(json_http "$ADMIN_KEY" GET /api/v1/hello/greetings)
expect "an API key arrives as api_key with every permission" \
  '.caller.type == "api_key" and (.caller.permissions | sort) == ["hello:admin", "hello:greet", "hello:read", "hello:write"]' "$as_key"
expect "the CLI runs its operations" "[.items[] | select(.message | test(\"run $RUN\"))] | length == 1" "$(omz e2e-admin hello greetings-list)"
expect "the CLI greets" '.message == "Hello from the CLI"' \
  "$(omz e2e-admin hello greetings-create --data "$(jq -nc --arg to "$MEMBER_ID" '{to: $to, message: "Hello from the CLI"}')")"
tools=$(mcp '{"jsonrpc": "2.0", "id": 5, "method": "tools/list", "params": {}}')
expect "MCP tools/list has its tools" '[.result.tools[].name] as $t | ["hello_greetings_list", "hello_greetings_create"] | all(. as $n | $t | index($n) != null)' "$tools"
expect "an MCP call arrives as an agent" '(.result.isError | not) and (.result.content[0].text | test("\"type\": ?\"agent\""))' \
  "$(call hello_greetings_list '{"limit": 5}')"

# A person made now reaches the service's event webhook, which writes it to the service's log.
events_arrive() {
  local body person
  body=$(jq -nc --arg e "eve.$RUN@example.com" '{name: "Eve Event", email: $e, password: "correct-horse-battery-1"}')
  person=$(omz e2e-admin api POST /api/v1/people --data "$body" | jq -r '.id // empty')
  [[ -n "$person" ]] || return 1
  for _ in $(seq 1 20); do
    modules logs hello --lines 100 | jq -r .text | grep -q "event person.created person=$person" && return 0
    sleep 3
  done
  echo "no event for $person in the service's log"
  return 1
}
check "events reach the service" events_arrive

check "omzero modules disable" modules disable hello
expect "a disabled module answers 404 module_disabled" '.error.code == "module_disabled"' "$(json_http "$ADMIN_KEY" GET /api/v1/hello/greetings)"
expect "its tools are gone" '[.result.tools[].name] | index("hello_greetings_list") == null' \
  "$(mcp '{"jsonrpc": "2.0", "id": 6, "method": "tools/list", "params": {}}')"
expect "its page is gone" '.pages | has("plugin:service.hello/greetings") | not' "$(json_http "$MEMBER_SESSION" GET /api/v1/platform/layout/resolved)"
check "omzero modules enable" modules enable hello
expect "it answers again" 'tostring == "200"' "$(status_of "$ADMIN_KEY" GET /api/v1/hello/greetings)"

newer=$(mktemp)
jq '.version = "0.1.1"' "$SERVICE_MANIFEST" >"$newer"
expect "omzero modules update redeploys a new version" '.version == "0.1.1" and .status == "running"' "$(modules update hello "$newer")"
expect "the UI entry follows the version" '[.plugins[] | select(.id == "service.hello") | .remote.entry] == ["/modules/hello/ui/remoteEntry.js?v=0.1.1"]' \
  "$(json_http "$MEMBER_SESSION" GET /api/v1/platform/layout)"
rm -f "$newer"

check "omzero modules remove keeps the data" modules remove hello
expect "a removed module answers 404" 'tostring == "404"' "$(status_of "$ADMIN_KEY" GET /api/v1/hello/greetings)"
check "install it again" modules install "$SERVICE_MANIFEST"
expect "the greetings are still there" "[.items[] | select(.message | test(\"run $RUN\"))] | length == 1" "$(omz e2e-admin hello greetings-list)"
# The module's chat account (hello@service.invalid), read as the admin through chat.request.
service_chat_user() {
  omz e2e-admin chat request --data '{"method": "GET", "path": "/api/v1/users/hello@service.invalid", "body": null}' 2>/dev/null || true
}
chat_on=$(omz e2e-admin chat info 2>/dev/null | jq -r '(.zulip_user_id // 0) > 0' 2>/dev/null || echo false)
if [[ "$chat_on" == true ]]; then
  expect "the module has a chat account" '.status == 200 and .body.user.is_active' "$(service_chat_user)"
fi
check "omzero modules remove --purge" modules remove hello --purge
check "install it once more" modules install "$SERVICE_MANIFEST"
expect "after a purge it starts empty" '.items == []' "$(omz e2e-admin hello greetings-list)"
if [[ "$chat_on" == true ]]; then
  # v0.2.5 left the purged module's Zulip account deactivated and could not make a new one ("Email is already in use").
  expect "installed again after a purge, it has its chat account back" '.status == 200 and .body.user.is_active' "$(service_chat_user)"
fi
if [[ -z "${OMZ_E2E_KEEP_SERVICE:-}" ]]; then
  check "remove it for good" modules remove hello --purge
fi
