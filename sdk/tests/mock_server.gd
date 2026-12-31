extends Node

## In-process mock lpservice + object storage download server for tests.
## Supports the endpoints used by the login, account, config, mail, chart,
## asset update, retry, cancellation, concurrency and download-progress flows.
##
## Optional query parameters on any request:
## - `delay_ms`: hold the response for N milliseconds before sending it
## - `chunk_size`: send the response in chunks of N bytes (streaming)
## - `chunk_delay_ms`: delay between streamed chunks in milliseconds

const API_KEY := "test-api-key"
const LOGIN_TOKEN := "test-token-123"
const PASSWORD := "password123"
const LARGE_FILE_SIZE := 131072
const SLOW_FILE_SIZE := 65536
const FILES := [
	"a.txt", "b.bin", "bad.txt",
	"p1.bin", "p2.bin", "p3.bin", "p4.bin",
	"s1.bin", "s2.bin", "large.bin",
]

const USER := {
	"id": "u1",
	"username": "alice",
	"email": "alice@example.com",
	"role": "user",
	"status": "active",
	"bannedUntil": null,
	"createdAt": "2026-01-01T00:00:00.000Z",
	"updatedAt": "2026-01-01T00:00:00.000Z",
}

var port: int
var listen_ok := false
var base_url := ""
var _server := TCPServer.new()
var _connections: Array[Dictionary] = []
var _file_cache: Dictionary = {}

# Test instrumentation / controls.
var request_log: Array[Dictionary] = []
var active_delayed_requests := 0
var peak_active_delayed_requests := 0
var flaky_failures_remaining := 2
var flaky_hits := 0
var flaky_post_failures_remaining := 2
var flaky_post_hits := 0
var maintenance_hits := 0
var rate_limit_failures_remaining := 1
var rate_limit_hits := 0
var drop_once_remaining := 1
var drop_once_hits := 0
var retry_after_seconds := 0.15
var parallel_delay_ms := 120

# Mutable account/config/mail/chart state.
var current_user: Dictionary = USER.duplicate(true)
var current_password := PASSWORD
var pending_email_change_code := ""
var config_version := 0
var config_value: Variant = null
var config_updated_at: Variant = null
var mails_state: Array[Dictionary] = [
	{
		"id": "mail-1",
		"title": "Maintenance notice",
		"content": "Server maintenance at 23:00",
		"sender": "System",
		"pinned": true,
		"createdAt": "2026-12-01T00:00:00.000Z",
		"updatedAt": "2026-12-01T00:00:00.000Z",
		"expiresAt": "2027-01-01T00:00:00.000Z",
		"read": false,
		"readAt": null,
	},
	{
		"id": "mail-2",
		"title": "Welcome",
		"content": "Welcome to lpservice",
		"sender": "System",
		"pinned": false,
		"createdAt": "2026-12-02T00:00:00.000Z",
		"updatedAt": "2026-12-02T00:00:00.000Z",
		"expiresAt": "2027-01-01T00:00:00.000Z",
		"read": false,
		"readAt": null,
	},
]
var deleted_mail_ids: Array[String] = []
var charts_state: Array[Dictionary] = [
	{
		"name": "existing.lpz",
		"path": "/SongPackages/Pending/existing.lpz",
		"title": "Existing Chart",
		"creator": "alice",
		"size": 128,
		"modified": "2026-12-01T00:00:00Z",
		"status": "pending",
		"url": "https://example.test/d/SongPackages/Pending/existing.lpz",
	},
]
var uploaded_chart_bytes := PackedByteArray()
var uploaded_chart_name := ""
var uploaded_chart_content_length := -1
var uploaded_chart_content_type := ""


func _init(p_port: int = 39123) -> void:
	port = p_port


func _ready() -> void:
	var err := _server.listen(port, "127.0.0.1")
	listen_ok = err == OK
	if not listen_ok:
		push_error("MockServer failed to listen on port %d: %s" % [port, error_string(err)])
	base_url = "http://127.0.0.1:%d" % port


func _exit_tree() -> void:
	for conn in _connections:
		var peer: StreamPeerTCP = conn["peer"]
		peer.disconnect_from_host()
	_connections.clear()
	_server.stop()


## Resets request counters and concurrency statistics between test cases.
func reset_stats() -> void:
	request_log.clear()
	active_delayed_requests = 0
	peak_active_delayed_requests = 0
	flaky_failures_remaining = 2
	flaky_hits = 0
	flaky_post_failures_remaining = 2
	flaky_post_hits = 0
	maintenance_hits = 0
	rate_limit_failures_remaining = 1
	rate_limit_hits = 0
	drop_once_remaining = 1
	drop_once_hits = 0


func _process(_delta: float) -> void:
	while _server.is_connection_available():
		var peer := _server.take_connection()
		if peer != null:
			_connections.append({
				"peer": peer,
				"buffer": PackedByteArray(),
				"handled": false,
				"out": PackedByteArray(),
				"out_offset": 0,
				"chunk_size": 0,
				"chunk_delay_ms": 0,
				"next_send_ms": 0,
				"counted_active": false,
			})

	var index := _connections.size() - 1
	while index >= 0:
		var conn: Dictionary = _connections[index]
		var peer: StreamPeerTCP = conn["peer"]
		peer.poll()
		if peer.get_status() != StreamPeerTCP.STATUS_CONNECTED:
			_release_active(conn)
			_connections.remove_at(index)
			index -= 1
			continue
		if not bool(conn["handled"]):
			var available := peer.get_available_bytes()
			if available > 0:
				var read_result: Array = peer.get_partial_data(available)
				if int(read_result[0]) == OK:
					var buffer: PackedByteArray = conn["buffer"]
					buffer.append_array(read_result[1])
					conn["buffer"] = buffer
			if _try_handle(conn):
				_release_active(conn)
				_connections.remove_at(index)
				index -= 1
				continue
		if bool(conn["handled"]):
			if _pump_response(conn):
				_release_active(conn)
				_connections.remove_at(index)
				index -= 1
				continue
		index -= 1


func _try_handle(conn: Dictionary) -> bool:
	var buffer: PackedByteArray = conn["buffer"]
	if buffer.is_empty():
		return false
	var header_end := _find_header_end(buffer)
	if header_end < 0:
		return false
	var header_text := buffer.slice(0, header_end).get_string_from_ascii()
	var lines := header_text.split("\r\n")
	if lines.is_empty():
		return false
	var request_parts := lines[0].split(" ")
	if request_parts.size() < 2:
		return false
	var method := request_parts[0]
	var target := request_parts[1]

	var headers := {}
	var duplicate_headers: Array[String] = []
	for line_index in range(1, lines.size()):
		var line := lines[line_index]
		var colon := line.find(":")
		if colon > 0:
			var header_name := line.substr(0, colon).strip_edges().to_lower()
			if headers.has(header_name):
				duplicate_headers.append(header_name)
			headers[header_name] = line.substr(colon + 1).strip_edges()

	var content_length := 0
	if headers.has("content-length"):
		content_length = int(headers["content-length"])
	var body_start := header_end + 4
	if buffer.size() < body_start + content_length:
		return false
	var body_bytes := buffer.slice(body_start, body_start + content_length)

	var parsed_target := _parse_target(target)
	var query: Dictionary = parsed_target["query"]
	request_log.append({
		"method": method,
		"path": str(parsed_target["path"]),
		"query": query,
		"headers": headers,
		"duplicate_headers": duplicate_headers,
		"body": body_bytes,
	})

	var response := _route(method, target, headers, body_bytes)
	var peer: StreamPeerTCP = conn["peer"]
	if response.is_empty():
		peer.disconnect_from_host()
		return true

	var delay_ms := int(str(query.get("delay_ms", "0")))
	var chunk_size := int(str(query.get("chunk_size", "0")))
	var chunk_delay_ms := int(str(query.get("chunk_delay_ms", "8")))
	if delay_ms > 0 or chunk_size > 0:
		conn["handled"] = true
		conn["out"] = response
		conn["out_offset"] = 0
		conn["chunk_size"] = chunk_size
		conn["chunk_delay_ms"] = chunk_delay_ms
		conn["next_send_ms"] = Time.get_ticks_msec() + maxi(delay_ms, 0)
		_mark_active(conn)
		return false

	peer.put_data(response)
	peer.disconnect_from_host()
	return true


func _pump_response(conn: Dictionary) -> bool:
	var now := Time.get_ticks_msec()
	if now < int(conn["next_send_ms"]):
		return false
	var out: PackedByteArray = conn["out"]
	var offset := int(conn["out_offset"])
	if offset >= out.size():
		return true
	var chunk_size := int(conn["chunk_size"])
	var end_offset := out.size()
	if chunk_size > 0:
		end_offset = mini(offset + chunk_size, out.size())
	var peer: StreamPeerTCP = conn["peer"]
	peer.put_data(out.slice(offset, end_offset))
	conn["out_offset"] = end_offset
	if end_offset >= out.size():
		peer.disconnect_from_host()
		return true
	conn["next_send_ms"] = now + maxi(1, int(conn["chunk_delay_ms"]))
	return false


func _mark_active(conn: Dictionary) -> void:
	if bool(conn.get("counted_active", false)):
		return
	conn["counted_active"] = true
	active_delayed_requests += 1
	if active_delayed_requests > peak_active_delayed_requests:
		peak_active_delayed_requests = active_delayed_requests


func _release_active(conn: Dictionary) -> void:
	if bool(conn.get("counted_active", false)):
		conn["counted_active"] = false
		active_delayed_requests = maxi(0, active_delayed_requests - 1)


func _find_header_end(buffer: PackedByteArray) -> int:
	var limit := buffer.size() - 3
	for i in range(limit):
		if buffer[i] == 13 and buffer[i + 1] == 10 and buffer[i + 2] == 13 and buffer[i + 3] == 10:
			return i
	return -1


func _route(method: String, target: String, headers: Dictionary, body_bytes: PackedByteArray) -> PackedByteArray:
	var parsed := _parse_target(target)
	var path: String = parsed["path"]
	var query: Dictionary = parsed["query"]

	if method == "GET" and path == "/api/account/me":
		if not _has_token(headers):
			return _error(401, "Unauthorized", "unauthorized", "missing or invalid token")
		return _json(200, "OK", {"user": current_user.duplicate(true)})

	if method == "PATCH" and path == "/api/account/me":
		if not _has_token(headers):
			return _error(401, "Unauthorized", "unauthorized", "missing or invalid token")
		var body: Variant = _parse_json_body(body_bytes)
		if typeof(body) != TYPE_DICTIONARY:
			return _error(400, "Bad Request", "invalid_json", "request body is not valid JSON")
		return _handle_update_profile(body)

	if method == "POST" and path == "/api/account/email-change/code":
		if not _has_token(headers):
			return _error(401, "Unauthorized", "unauthorized", "missing or invalid token")
		var body: Variant = _parse_json_body(body_bytes)
		if typeof(body) != TYPE_DICTIONARY:
			return _error(400, "Bad Request", "invalid_json", "request body is not valid JSON")
		var new_email := str(body.get("email", ""))
		if new_email == "" or not new_email.contains("@"):
			return _error(400, "Bad Request", "invalid_email", "invalid email")
		if new_email == "not-allowed@example.com":
			return _error(400, "Bad Request", "email_not_allowed", "email provider not allowed")
		pending_email_change_code = "123456"
		return _json(200, "OK", {"ok": true, "retryAfterSeconds": 60, "expiresInSeconds": 600})

	if method == "PUT" and path == "/api/account/password":
		if not _has_token(headers):
			return _error(401, "Unauthorized", "unauthorized", "missing or invalid token")
		var body: Variant = _parse_json_body(body_bytes)
		if typeof(body) != TYPE_DICTIONARY:
			return _error(400, "Bad Request", "invalid_json", "request body is not valid JSON")
		if str(body.get("currentPassword", "")) != current_password:
			return _error(400, "Bad Request", "invalid_current_password", "current password is incorrect")
		var new_password := str(body.get("newPassword", ""))
		if new_password.length() < 8:
			return _error(400, "Bad Request", "invalid_password", "new password too short")
		current_password = new_password
		return _json(200, "OK", {"ok": true})

	if method == "GET" and path == "/api/account/config":
		if not _has_token(headers):
			return _error(401, "Unauthorized", "unauthorized", "missing or invalid token")
		return _json(200, "OK", {
			"version": config_version,
			"config": config_value,
			"updatedAt": config_updated_at,
		})

	if method == "PUT" and path == "/api/account/config":
		if not _has_token(headers):
			return _error(401, "Unauthorized", "unauthorized", "missing or invalid token")
		var body: Variant = _parse_json_body(body_bytes)
		if typeof(body) != TYPE_DICTIONARY:
			return _error(400, "Bad Request", "invalid_json", "request body is not valid JSON")
		if not body.has("version"):
			return _error(400, "Bad Request", "invalid_version", "version is required")
		if not body.has("config"):
			return _error(400, "Bad Request", "invalid_config", "config is required")
		if int(body["version"]) != config_version:
			return _error(
				409, "Conflict", "version_conflict", "config version mismatch",
				{"version": config_version}
			)
		config_version += 1
		config_value = body["config"]
		config_updated_at = "2026-12-28T00:00:00.000Z"
		return _json(200, "OK", {
			"version": config_version,
			"config": config_value,
			"updatedAt": config_updated_at,
		})

	if path == "/api/mails" or path.begins_with("/api/mails/"):
		if not _has_api_key(headers) or not _has_token(headers):
			return _error(401, "Unauthorized", "unauthorized", "missing or invalid credentials")
		if method == "GET" and path == "/api/mails":
			return _json(200, "OK", {"mails": mails_state.duplicate(true)})
		if method == "POST" and path.begins_with("/api/mails/") and path.ends_with("/read"):
			var id_start := "/api/mails/".length()
			var id_length := path.length() - id_start - "/read".length()
			return _handle_mail_read(path.substr(id_start, id_length).uri_decode())
		if method == "DELETE" and path.begins_with("/api/mails/"):
			return _handle_mail_delete(path.substr("/api/mails/".length()).uri_decode())
		return _error(404, "Not Found", "not_found", "unknown path " + path)

	if method == "GET" and path == "/api/charts/mine":
		if not _has_token(headers):
			return _error(401, "Unauthorized", "unauthorized", "missing or invalid token")
		return _json(200, "OK", {"charts": charts_state.duplicate(true), "skipped": 0})

	if method == "PUT" and path == "/api/charts/upload":
		if not _has_token(headers):
			return _error(401, "Unauthorized", "unauthorized", "missing or invalid token")
		return _handle_chart_upload(headers, query, body_bytes)

	if method == "POST" and path == "/api/charts/remove":
		if not _has_token(headers):
			return _error(401, "Unauthorized", "unauthorized", "missing or invalid token")
		var body: Variant = _parse_json_body(body_bytes)
		if typeof(body) != TYPE_DICTIONARY:
			return _error(400, "Bad Request", "invalid_json", "request body is not valid JSON")
		return _handle_chart_remove(body)

	if method == "GET" and (path == "/api/download" or path == "/api/sha256"):
		if not _has_api_key(headers):
			return _error(401, "Unauthorized", "unauthorized", "missing or invalid API key")
		return _handle_manifest(path, str(query.get("module", "")))

	if method == "GET" and path.begins_with("/files/"):
		var file_name := path.substr("/files/".length())
		if not _has_file(file_name):
			return _error(404, "Not Found", "not_found", "file not found")
		return _raw_response(200, "OK", "application/octet-stream", _file_bytes(file_name))

	if method == "GET" and path == "/api/test/flaky":
		flaky_hits += 1
		if flaky_failures_remaining > 0:
			flaky_failures_remaining -= 1
			return _error(500, "Internal Server Error", "internal_error", "transient failure")
		return _json(200, "OK", {"ok": true, "attempts": flaky_hits})

	if method == "GET" and path == "/api/test/maintenance":
		maintenance_hits += 1
		return _error(503, "Service Unavailable", "service_maintenance", "service under maintenance")

	if method == "GET" and path == "/api/test/rate_limited":
		rate_limit_hits += 1
		if rate_limit_failures_remaining > 0:
			rate_limit_failures_remaining -= 1
			return _json_with_headers(
				429,
				"Too Many Requests",
				{"error": "rate_limited", "message": "too many requests"},
				PackedStringArray(["Retry-After: %s" % str(retry_after_seconds)])
			)
		return _json(200, "OK", {"ok": true, "attempts": rate_limit_hits})

	if method == "GET" and path == "/api/test/drop_once":
		drop_once_hits += 1
		if drop_once_remaining > 0:
			drop_once_remaining -= 1
			return PackedByteArray()
		return _json(200, "OK", {"ok": true, "attempts": drop_once_hits})

	if method == "GET" and path == "/api/test/slow":
		return _json(200, "OK", {"ok": true})

	if method == "POST":
		var body: Variant = _parse_json_body(body_bytes)
		if typeof(body) != TYPE_DICTIONARY:
			return _error(400, "Bad Request", "invalid_json", "request body is not valid JSON")
		return _route_post(path, body)

	return _error(404, "Not Found", "not_found", "unknown path " + path)


func _route_post(path: String, body: Dictionary) -> PackedByteArray:
	if path == "/api/account/login":
		var email := str(body.get("email", "")).to_lower()
		var password := str(body.get("password", ""))
		if email == "banned@example.com" and password == PASSWORD:
			return _error(403, "Forbidden", "account_banned", "account is banned", {"bannedUntil": null})
		if email != str(current_user.get("email", "")).to_lower() or password != current_password:
			return _error(401, "Unauthorized", "invalid_credentials", "invalid email or password")
		return _json(200, "OK", {
			"token": LOGIN_TOKEN,
			"expiresAt": "2027-01-01T00:00:00.000Z",
			"user": current_user.duplicate(true),
		})

	if path == "/api/account/register/code" or path == "/api/account/password-reset/code":
		return _json(200, "OK", {"ok": true, "retryAfterSeconds": 60, "expiresInSeconds": 600})

	if path == "/api/account/register":
		if str(body.get("code", "")) != "123456":
			return _error(400, "Bad Request", "invalid_code", "verification code is incorrect", {"remainingAttempts": 4})
		return _json(201, "Created", {
			"token": LOGIN_TOKEN,
			"expiresAt": "2027-01-01T00:00:00.000Z",
			"user": USER,
		})

	if path == "/api/account/password-reset":
		return _json(200, "OK", {"ok": true})

	if path == "/api/account/logout":
		return _json(200, "OK", {"ok": true})

	if path == "/api/test/flaky_post":
		flaky_post_hits += 1
		if flaky_post_failures_remaining > 0:
			flaky_post_failures_remaining -= 1
			return _error(500, "Internal Server Error", "internal_error", "transient failure")
		return _json(200, "OK", {"ok": true, "attempts": flaky_post_hits})

	return _error(404, "Not Found", "not_found", "unknown path " + path)


func _parse_json_body(body_bytes: PackedByteArray) -> Variant:
	if body_bytes.is_empty():
		return {}
	return JSON.parse_string(body_bytes.get_string_from_utf8())


func _handle_update_profile(body: Dictionary) -> PackedByteArray:
	var new_username := str(body.get("username", ""))
	var new_email := str(body.get("email", ""))
	if new_username == "" and new_email == "":
		return _error(400, "Bad Request", "invalid_input", "username or email is required")
	if new_email != "":
		var code := str(body.get("code", ""))
		if code == "" or pending_email_change_code == "":
			return _error(400, "Bad Request", "code_not_found", "verification code not found")
		if code != pending_email_change_code:
			return _error(
				400, "Bad Request", "invalid_code", "verification code is incorrect",
				{"remainingAttempts": 4}
			)
		if new_email == "not-allowed@example.com":
			return _error(400, "Bad Request", "email_not_allowed", "email provider not allowed")
		current_user["email"] = new_email
	if new_username != "":
		current_user["username"] = new_username
	current_user["updatedAt"] = "2026-12-28T00:00:00.000Z"
	return _json(200, "OK", {"user": current_user.duplicate(true)})


func _find_mail(id: String) -> Dictionary:
	for mail in mails_state:
		if str(mail.get("id", "")) == id:
			return mail
	return {}


func _handle_mail_read(id: String) -> PackedByteArray:
	var mail := _find_mail(id)
	if mail.is_empty():
		return _error(404, "Not Found", "mail_not_found", "mail not found")
	if not bool(mail.get("read", false)):
		mail["read"] = true
		mail["readAt"] = "2026-12-28T00:05:00.000Z"
	return _json(200, "OK", {"ok": true, "readAt": mail.get("readAt")})


func _handle_mail_delete(id: String) -> PackedByteArray:
	if deleted_mail_ids.has(id):
		return _json(200, "OK", {"ok": true})
	for index in range(mails_state.size()):
		if str(mails_state[index].get("id", "")) == id:
			mails_state.remove_at(index)
			deleted_mail_ids.append(id)
			return _json(200, "OK", {"ok": true})
	return _error(404, "Not Found", "mail_not_found", "mail not found")


func _handle_chart_upload(
	headers: Dictionary,
	query: Dictionary,
	body_bytes: PackedByteArray
) -> PackedByteArray:
	if not headers.has("content-length"):
		return _error(411, "Length Required", "length_required", "Content-Length header is required")
	if str(headers.get("content-type", "")).to_lower() != "application/octet-stream":
		return _error(
			415, "Unsupported Media Type", "unsupported_media_type",
			"request body must be raw binary"
		)
	if int(headers["content-length"]) != body_bytes.size():
		return _error(
			400, "Bad Request", "length_mismatch",
			"uploaded byte count does not match Content-Length"
		)
	var requested_name := str(query.get("name", ""))
	if not _is_valid_chart_name(requested_name):
		return _error(400, "Bad Request", "invalid_name", "invalid chart file name")
	var final_name := requested_name
	if _chart_name_exists(final_name):
		var base := requested_name.get_basename()
		var ext := requested_name.get_extension()
		var counter := 1
		while _chart_name_exists("%s (%d).%s" % [base, counter, ext]):
			counter += 1
		final_name = "%s (%d).%s" % [base, counter, ext]
	var renamed := final_name != requested_name
	var chart_path := "/SongPackages/Pending/%s" % final_name
	uploaded_chart_bytes = body_bytes.duplicate()
	uploaded_chart_name = requested_name
	uploaded_chart_content_length = body_bytes.size()
	uploaded_chart_content_type = str(headers.get("content-type", ""))
	charts_state.append({
		"name": final_name,
		"path": chart_path,
		"title": "Uploaded Chart",
		"creator": str(current_user.get("username", "")),
		"size": body_bytes.size(),
		"modified": "2026-12-28T00:00:00Z",
		"status": "pending",
		"url": "%s/d/SongPackages/Pending/%s" % [base_url, final_name.uri_encode()],
	})
	return _json(200, "OK", {
		"ok": true,
		"name": final_name,
		"path": chart_path,
		"title": "Uploaded Chart",
		"renamed": renamed,
	})


func _handle_chart_remove(body: Dictionary) -> PackedByteArray:
	var chart_path := str(body.get("path", ""))
	if not chart_path.begins_with("/SongPackages/"):
		return _error(400, "Bad Request", "invalid_path", "invalid chart path")
	for index in range(charts_state.size()):
		if str(charts_state[index].get("path", "")) == chart_path:
			charts_state.remove_at(index)
			return _json(200, "OK", {"ok": true})
	return _error(404, "Not Found", "chart_not_found", "chart not found")


func _is_valid_chart_name(chart_name: String) -> bool:
	if chart_name == "" or chart_name == "." or chart_name == "..":
		return false
	if chart_name.contains("/") or chart_name.contains("\\"):
		return false
	return chart_name.get_extension().to_lower() == "lpz"


func _chart_name_exists(chart_name: String) -> bool:
	for chart in charts_state:
		if str(chart.get("name", "")) == chart_name:
			return true
	return false


func _manifest_files(module: String) -> Array:
	match module:
		"sympathy":
			return [{"name": "a.txt"}, {"name": "b.bin"}]
		"broken":
			return [{"name": "bad.txt"}]
		"parallel":
			var delay_query := "?delay_ms=%d" % parallel_delay_ms
			return [
				{"name": "p1.bin", "query": delay_query},
				{"name": "p2.bin", "query": delay_query},
				{"name": "p3.bin", "query": delay_query},
				{"name": "p4.bin", "query": delay_query},
			]
		"slow":
			var slow_query := "?chunk_size=2048&chunk_delay_ms=30"
			return [
				{"name": "s1.bin", "query": slow_query},
				{"name": "s2.bin", "query": slow_query},
			]
		"large":
			return [{"name": "large.bin", "query": "?chunk_size=8192&chunk_delay_ms=15"}]
	return []


func _handle_manifest(request_path: String, module: String) -> PackedByteArray:
	var entries := _manifest_files(module)
	if entries.is_empty():
		return _error(400, "Bad Request", "invalid_module", "invalid module '%s'" % module)
	var files: Array = []
	for entry in entries:
		var file_name := str(entry["name"])
		var data := _file_bytes(file_name)
		var digest := _sha256_hex(data)
		if module == "broken":
			digest = "0".repeat(64)
		var out := {
			"name": file_name,
			"path": "SongPackages/%s/%s" % [module, file_name],
			"size": data.size(),
			"modified": "2026-01-01T00:00:00Z",
		}
		if request_path == "/api/sha256":
			out["sha256"] = digest
		else:
			out["url"] = "%s/files/%s%s" % [base_url, file_name, str(entry.get("query", ""))]
		files.append(out)
	return _json(200, "OK", {"module": module, "files": files})


func _parse_target(target: String) -> Dictionary:
	var path := target
	var query := {}
	var query_index := target.find("?")
	if query_index >= 0:
		path = target.substr(0, query_index)
		for pair in target.substr(query_index + 1).split("&"):
			var eq := pair.find("=")
			if eq > 0:
				query[pair.substr(0, eq).uri_decode()] = pair.substr(eq + 1).uri_decode()
	return {"path": path, "query": query}


func _has_api_key(headers: Dictionary) -> bool:
	if str(headers.get("x-api-key", "")) == API_KEY:
		return true
	return str(headers.get("authorization", "")) == "Bearer " + API_KEY


func _has_token(headers: Dictionary) -> bool:
	return str(headers.get("authorization", "")) == "Bearer " + LOGIN_TOKEN


func _has_file(file_name: String) -> bool:
	return FILES.has(file_name)


func _file_bytes(file_name: String) -> PackedByteArray:
	if _file_cache.has(file_name):
		return _file_cache[file_name]
	var bytes := PackedByteArray()
	match file_name:
		"a.txt":
			bytes = "hello lpservice\n".to_utf8_buffer()
		"bad.txt":
			bytes = "corrupted-or-whatever".to_utf8_buffer()
		"b.bin":
			for repeat in range(4):
				for value in range(256):
					bytes.append(value)
		"p1.bin":
			bytes = "parallel payload 1\n".to_utf8_buffer()
		"p2.bin":
			bytes = "parallel payload 2\n".to_utf8_buffer()
		"p3.bin":
			bytes = "parallel payload 3\n".to_utf8_buffer()
		"p4.bin":
			bytes = "parallel payload 4\n".to_utf8_buffer()
		"s1.bin":
			bytes = _pattern_bytes(SLOW_FILE_SIZE, 1)
		"s2.bin":
			bytes = _pattern_bytes(SLOW_FILE_SIZE, 2)
		"large.bin":
			bytes = _pattern_bytes(LARGE_FILE_SIZE, 7)
		_:
			bytes = PackedByteArray()
	_file_cache[file_name] = bytes
	return bytes


func _pattern_bytes(size: int, seed: int) -> PackedByteArray:
	var bytes := PackedByteArray()
	bytes.resize(size)
	for i in range(size):
		bytes[i] = (i * 7 + seed) % 256
	return bytes


func _sha256_hex(data: PackedByteArray) -> String:
	var ctx := HashingContext.new()
	ctx.start(HashingContext.HASH_SHA256)
	ctx.update(data)
	return ctx.finish().hex_encode()


func _error(status: int, status_text: String, code: String, message: String, details: Dictionary = {}) -> PackedByteArray:
	var payload := {"error": code, "message": message}
	for key in details.keys():
		payload[key] = details[key]
	return _json(status, status_text, payload)


func _json(status: int, status_text: String, payload: Dictionary) -> PackedByteArray:
	return _raw_response(status, status_text, "application/json", JSON.stringify(payload).to_utf8_buffer())


func _json_with_headers(status: int, status_text: String, payload: Dictionary, extra_headers: PackedStringArray) -> PackedByteArray:
	return _raw_response(
		status,
		status_text,
		"application/json",
		JSON.stringify(payload).to_utf8_buffer(),
		extra_headers
	)


func _raw_response(
	status: int,
	status_text: String,
	content_type: String,
	body: PackedByteArray,
	extra_headers: PackedStringArray = PackedStringArray()
) -> PackedByteArray:
	var head := "HTTP/1.1 %d %s\r\nContent-Type: %s\r\nContent-Length: %d\r\nConnection: close\r\n" % [
		status,
		status_text,
		content_type,
		body.size(),
	]
	for header in extra_headers:
		head += header + "\r\n"
	head += "\r\n"
	var out := head.to_utf8_buffer()
	out.append_array(body)
	return out
