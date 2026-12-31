extends SceneTree

const TEST_ROOT := "user://lpservice_test_smoke"

var _failures: Array[String] = []


func _initialize() -> void:
	_run.call_deferred()


func _run() -> void:
	_test_error_from_response()
	_test_error_helpers()
	_test_version_and_user_agent()
	_test_cancel_token_and_error()
	_test_retry_policy_helpers()
	_test_session_store()
	_test_session_migration()
	_test_session_corruption()
	_test_session_custom_key()
	_test_hash()
	_test_build_url_and_headers()
	await _test_login_dialog()
	await _test_modules()
	await _test_request_without_tree()
	_cleanup_dir(TEST_ROOT)
	if _failures.is_empty():
		print("SMOKE PASS")
		quit(0)
	else:
		for item in _failures:
			printerr("FAIL: " + item)
		print("SMOKE FAILED (%d)" % _failures.size())
		quit(1)


func _check(condition: bool, message: String) -> void:
	if not condition:
		_failures.append(message)


func _test_error_from_response() -> void:
	var error := LpError.from_response(409, {
		"error": "version_conflict",
		"message": "version mismatch",
		"version": 3,
	})
	_check(error.code == "version_conflict", "error code parsed")
	_check(error.message == "version mismatch", "error message parsed")
	_check(error.status == 409, "error status kept")
	_check(int(error.details.get("version", -1)) == 3, "error details kept")

	var plain := LpError.from_response(500, null)
	_check(plain.code == "http_500", "non-JSON error gets fallback code")
	_check(plain.status == 500, "non-JSON error keeps status")


func _test_error_helpers() -> void:
	var maintenance := LpError.from_response(503, {"error": "service_maintenance", "message": "down"})
	_check(maintenance.is_maintenance(), "maintenance detection by code")
	var maintenance_status := LpError.new("http_503", "down", 503)
	_check(maintenance_status.is_maintenance(), "maintenance detection by status")
	var unauthorized := LpError.from_response(401, {"error": "unauthorized", "message": "nope"})
	_check(unauthorized.is_unauthorized(), "unauthorized detection")


func _test_version_and_user_agent() -> void:
	_check(LpClient.VERSION == "1.0.0", "SDK version is 1.0.0, got %s" % LpClient.VERSION)
	_check(LpClient.SDK_VERSION == LpClient.VERSION, "SDK_VERSION mirrors VERSION")
	_check(
		LpClient.USER_AGENT == "lpservice-godot/" + LpClient.VERSION,
		"USER_AGENT is derived from VERSION, got %s" % LpClient.USER_AGENT
	)
	_check(LpClient.USER_AGENT.contains(LpClient.VERSION), "USER_AGENT contains version")
	var client := LpClient.new()
	var headers := client.build_headers(LpClient.AuthMode.NONE, false)
	_check(headers.has("User-Agent: %s" % LpClient.USER_AGENT), "headers use versioned user agent")
	client.free()


func _test_cancel_token_and_error() -> void:
	var token := LpCancelToken.new()
	_check(not token.is_cancelled(), "cancel token starts active")
	token.cancel()
	_check(token.is_cancelled(), "cancel token reports cancelled")
	token.reset()
	_check(not token.is_cancelled(), "cancel token can be reset")
	var cancelled := LpError.transport(LpError.CANCELLED, "cancelled")
	_check(cancelled.is_cancelled(), "cancelled error helper")
	_check(not LpError.transport(LpError.TIMEOUT, "timeout").is_cancelled(), "timeout is not cancelled")


func _test_retry_policy_helpers() -> void:
	var client := LpClient.new()
	_check(client.max_retries >= 0, "max_retries has a safe default")
	_check(client.retry_base_delay_sec > 0.0, "retry base delay default is positive")
	_check(client.retry_max_delay_sec >= client.retry_base_delay_sec, "retry max delay >= base delay")
	_check(not client.retry_non_idempotent, "non-idempotent methods not retried by default")

	_check(client._is_retryable_error(LpError.transport(LpError.TIMEOUT, "t")), "timeout retryable")
	_check(client._is_retryable_error(LpError.transport(LpError.NETWORK_ERROR, "n")), "network error retryable")
	_check(client._is_retryable_error(LpError.from_response(500, null)), "HTTP 500 retryable")
	_check(client._is_retryable_error(LpError.from_response(502, null)), "HTTP 502 retryable")
	_check(client._is_retryable_error(LpError.from_response(503, null)), "plain HTTP 503 retryable")
	_check(client._is_retryable_error(LpError.from_response(429, null)), "HTTP 429 retryable")
	var maintenance := LpError.from_response(503, {"error": "service_maintenance", "message": "down"})
	_check(not client._is_retryable_error(maintenance), "service_maintenance not retryable")
	_check(not client._is_retryable_error(LpError.from_response(401, null)), "HTTP 401 not retryable")
	_check(not client._is_retryable_error(LpError.transport(LpError.CANCELLED, "c")), "cancelled not retryable")
	_check(
		not client._is_retryable_error(LpError.transport(LpError.CHECKSUM_MISMATCH, "c")),
		"checksum mismatch not retryable"
	)

	client.retry_base_delay_sec = 0.5
	client.retry_max_delay_sec = 4.0
	_check(
		is_equal_approx(client._retry_delay_sec(LpError.from_response(500, null), 0), 0.5),
		"first backoff equals base delay"
	)
	_check(
		is_equal_approx(client._retry_delay_sec(LpError.from_response(500, null), 2), 2.0),
		"backoff doubles per retry"
	)
	var rate_error := LpError.from_response(429, {
		"error": "rate_limited",
		"message": "slow down",
		"retryAfterSeconds": 3.0,
	})
	_check(
		is_equal_approx(client._retry_delay_sec(rate_error, 0), 3.0),
		"retryAfterSeconds overrides backoff"
	)
	client.retry_max_delay_sec = 1.0
	_check(
		is_equal_approx(client._retry_delay_sec(rate_error, 0), 1.0),
		"retry delay capped by retry_max_delay_sec"
	)
	client.free()


func _test_session_store() -> void:
	var path := TEST_ROOT.path_join("session.json")
	var store := LpSessionStore.new(path)
	var empty := store.load_session()
	_check(empty.ok and empty.data.is_empty(), "missing session returns empty dict")

	var session := {"token": "secret-token-123", "expiresAt": "2027-01-01T00:00:00.000Z", "user": {"username": "alice"}}
	var saved := store.save_session(session)
	_check(saved.ok, "session saved")
	_check(FileAccess.file_exists(path), "session file written")
	_check(not _file_contains(path, "secret-token-123"), "session file does not contain token in plaintext")
	_check(not _file_contains(path, "alice"), "session file does not contain user data in plaintext")
	var loaded := store.load_session()
	_check(loaded.ok, "session loaded")
	if loaded.ok:
		_check(str(loaded.data.get("token", "")) == "secret-token-123", "session token round-trips")
		_check(str(loaded.data.get("user", {}).get("username", "")) == "alice", "session user round-trips")
		_check(str(loaded.data.get("expiresAt", "")) == "2027-01-01T00:00:00.000Z", "session extra fields round-trip")
	var fresh_store := LpSessionStore.new(path)
	var reloaded := fresh_store.load_session()
	_check(
		reloaded.ok and str(reloaded.data.get("token", "")) == "secret-token-123",
		"session loads through a new store instance"
	)

	store.clear_session()
	_check(not FileAccess.file_exists(path), "clear_session removes file")
	var after_clear := store.load_session()
	_check(after_clear.ok and after_clear.data.is_empty(), "session cleared")


func _test_session_migration() -> void:
	var path := TEST_ROOT.path_join("legacy_session.json")
	DirAccess.make_dir_recursive_absolute(TEST_ROOT)
	var legacy := {"token": "legacy-token-xyz", "user": {"username": "legacy_user"}}
	var file := FileAccess.open(path, FileAccess.WRITE)
	file.store_string(JSON.stringify(legacy, "\t"))
	file.close()
	_check(_file_contains(path, "legacy-token-xyz"), "legacy fixture starts as plaintext")

	var store := LpSessionStore.new(path)
	var loaded := store.load_session()
	_check(loaded.ok, "legacy plaintext session loads")
	if loaded.ok:
		_check(str(loaded.data.get("token", "")) == "legacy-token-xyz", "legacy token preserved")
		_check(str(loaded.data.get("user", {}).get("username", "")) == "legacy_user", "legacy user preserved")
	_check(not _file_contains(path, "legacy-token-xyz"), "legacy session re-saved encrypted on load")
	var reloaded := store.load_session()
	_check(
		reloaded.ok and str(reloaded.data.get("token", "")) == "legacy-token-xyz",
		"migrated session loads again"
	)

	var client := LpClient.new()
	client.auth.session_store.path = path
	_check(client.auth.restore_session(), "restore_session restores migrated session")
	_check(client.token == "legacy-token-xyz", "restore_session sets migrated token")
	client.free()


func _test_session_corruption() -> void:
	var path := TEST_ROOT.path_join("corrupt_session.json")
	DirAccess.make_dir_recursive_absolute(TEST_ROOT)
	var file := FileAccess.open(path, FileAccess.WRITE)
	file.store_buffer(PackedByteArray([0x00, 0x01, 0x02, 0xfe, 0xff]))
	file.close()
	var store := LpSessionStore.new(path)
	var loaded := store.load_session()
	_check(not loaded.ok, "corrupt session fails to load")
	_check(
		loaded.error != null and loaded.error.code == LpError.DECRYPTION_ERROR,
		"corrupt session returns decryption_error"
	)
	_check(loaded.error != null and loaded.error.is_decryption_error(), "decryption_error helper")
	var client := LpClient.new()
	client.auth.session_store.path = path
	_check(not client.auth.restore_session(), "restore_session returns false for corrupt session")
	_check(client.token == "", "corrupt session does not set token")
	client.free()

	var text_path := TEST_ROOT.path_join("garbage_session.json")
	var text_file := FileAccess.open(text_path, FileAccess.WRITE)
	text_file.store_string("not json at all")
	text_file.close()
	var text_loaded := LpSessionStore.new(text_path).load_session()
	_check(
		not text_loaded.ok and text_loaded.error.code == LpError.DECRYPTION_ERROR,
		"non-JSON legacy file returns decryption_error"
	)

	# Encrypted file with tampered/truncated ciphertext must not crash.
	store.clear_session()
	var saved := store.save_session({"token": "tamper-token-456"})
	_check(saved.ok, "tamper fixture saved")
	var bytes := FileAccess.get_file_as_bytes(path)
	_check(bytes.size() > 4, "encrypted file has content")
	var last_index := bytes.size() - 1
	bytes[last_index] = bytes[last_index] ^ 0xFF
	var tampered_file := FileAccess.open(path, FileAccess.WRITE)
	tampered_file.store_buffer(bytes)
	tampered_file.close()
	var tampered := store.load_session()
	_check(
		not tampered.ok and tampered.error.code == LpError.DECRYPTION_ERROR,
		"tampered encrypted session returns decryption_error"
	)


func _test_session_custom_key() -> void:
	var path := TEST_ROOT.path_join("keyed_session.json")
	var store := LpSessionStore.new(path, "app-secret-A")
	var saved := store.save_session({"token": "keyed-token-999"})
	_check(saved.ok, "custom key session saved")
	_check(not _file_contains(path, "keyed-token-999"), "custom key session hides token on disk")

	var same := LpSessionStore.new(path)
	_check(same.set_encryption_key("app-secret-A") == same, "set_encryption_key returns self")
	var loaded := same.load_session()
	_check(
		loaded.ok and str(loaded.data.get("token", "")) == "keyed-token-999",
		"custom key session loads with same key"
	)
	var wrong := LpSessionStore.new(path, "app-secret-B")
	var failed := wrong.load_session()
	_check(
		not failed.ok and failed.error.code == LpError.DECRYPTION_ERROR,
		"wrong custom key returns decryption_error"
	)
	var missing_key := LpSessionStore.new(path)
	var failed_default := missing_key.load_session()
	_check(
		not failed_default.ok and failed_default.error.code == LpError.DECRYPTION_ERROR,
		"missing custom key returns decryption_error"
	)


func _file_contains(path: String, needle: String) -> bool:
	if not FileAccess.file_exists(path):
		return false
	var bytes := FileAccess.get_file_as_bytes(path)
	return bytes.hex_encode().contains(needle.to_utf8_buffer().hex_encode())


func _test_hash() -> void:
	var path := TEST_ROOT.path_join("hash.txt")
	DirAccess.make_dir_recursive_absolute(TEST_ROOT)
	var file := FileAccess.open(path, FileAccess.WRITE)
	file.store_string("abc")
	file.close()
	var client := LpClient.new()
	var digest: String = await client.asset.sha256_file(path)
	_check(
		digest == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		"sha256 of 'abc' matches, got %s" % digest
	)
	client.free()


func _test_build_url_and_headers() -> void:
	var client := LpClient.new()
	client.configure("https://example.test/", "key123", "tok456")
	_check(client.base_url == "https://example.test", "base_url trims trailing slash")
	_check(
		client.build_url("/api/sha256", {"module": "sympathy"}) == "https://example.test/api/sha256?module=sympathy",
		"build_url appends query"
	)
	var api_headers := client.build_headers(LpClient.AuthMode.API_KEY, false)
	_check(api_headers.has("X-API-Key: key123"), "api key header added")
	_check(not _has_auth_header(api_headers), "token header omitted for API_KEY mode")
	var both_headers := client.build_headers(LpClient.AuthMode.BOTH, true)
	_check(both_headers.has("X-API-Key: key123"), "BOTH mode adds API key")
	_check(both_headers.has("Authorization: Bearer tok456"), "BOTH mode adds token")
	_check(both_headers.has("Content-Type: application/json"), "json body sets content type")
	var raw_headers := client.build_raw_headers(
		LpClient.AuthMode.BOTH,
		"application/octet-stream",
		42,
		PackedStringArray(["X-Custom: 1"])
	)
	_check(raw_headers.has("Content-Type: application/octet-stream"), "raw headers set content type")
	_check(raw_headers.has("Content-Length: 42"), "raw headers set content length")
	_check(raw_headers.has("X-API-Key: key123"), "raw BOTH adds API key")
	_check(raw_headers.has("Authorization: Bearer tok456"), "raw BOTH adds token")
	_check(raw_headers.has("X-Custom: 1"), "raw headers include extra headers")
	_check(_has_header_prefix(raw_headers, "User-Agent:"), "raw headers include user agent")
	var token_raw_headers := client.build_raw_headers(
		LpClient.AuthMode.TOKEN, "application/octet-stream", 5
	)
	_check(not token_raw_headers.has("X-API-Key: key123"), "raw TOKEN omits api key")
	_check(token_raw_headers.has("Authorization: Bearer tok456"), "raw TOKEN adds token")
	client.free()


func _test_login_dialog() -> void:
	_check(
		LpLoginDialog.describe_login_error(
			LpError.from_response(401, {"error": "invalid_credentials", "message": "bad"})
		) == "邮箱或密码错误。",
		"dialog maps invalid_credentials"
	)
	_check(
		LpLoginDialog.describe_login_error(
			LpError.from_response(403, {
				"error": "account_banned",
				"message": "banned",
				"bannedUntil": "2027-01-01T00:00:00.000Z",
			})
		).contains("2027-01-01T00:00:00.000Z"),
		"dialog maps account_banned with bannedUntil"
	)
	_check(
		LpLoginDialog.describe_login_error(
			LpError.from_response(403, {"error": "account_banned", "message": "banned", "bannedUntil": null})
		) == "账户已被封禁。",
		"dialog maps account_banned without bannedUntil"
	)
	_check(
		LpLoginDialog.describe_login_error(
			LpError.from_response(503, {"error": "service_maintenance", "message": "down"})
		) == "服务维护中，请稍后再试。",
		"dialog maps service_maintenance"
	)
	_check(
		LpLoginDialog.describe_login_error(LpError.transport(LpError.TIMEOUT, "timeout"))
		== "请求超时，请稍后重试。",
		"dialog maps timeout"
	)
	_check(
		LpLoginDialog.describe_login_error(LpError.transport(LpError.NETWORK_ERROR, "net"))
		== "网络连接失败，请检查网络后重试。",
		"dialog maps network_error"
	)
	_check(
		LpLoginDialog.describe_login_error(LpError.new("custom_error", "custom message")) == "custom message",
		"dialog falls back to server message"
	)
	_check(
		LpLoginDialog.describe_login_error(LpError.new("custom_error", "")) == "登录失败，请稍后重试。",
		"dialog falls back to default message"
	)
	_check(LpLoginDialog.is_valid_email("alice@example.com"), "dialog accepts valid email")
	_check(not LpLoginDialog.is_valid_email("alice"), "dialog rejects email without @")
	_check(not LpLoginDialog.is_valid_email("alice@example"), "dialog rejects email without tld")
	_check(not LpLoginDialog.is_valid_email("alice @example.com"), "dialog rejects email with whitespace")

	var client := LpClient.new()
	client.configure("https://example.test/", "key123")
	var dialog := LpLoginDialog.new()
	root.add_child(dialog)
	_check(not dialog.visible, "dialog starts hidden")
	_check(dialog.theme != null and dialog.theme.default_font is SystemFont, "dialog uses MD3 system font theme")
	_check(dialog._card.has_theme_stylebox_override("panel"), "card applies MD3 surface style")
	_check(dialog._login_button.has_theme_stylebox_override("normal"), "login button applies filled style")
	_check(dialog._forgot_button.text == "忘记密码", "forgot password button label")
	_check(dialog._register_button.text == "注册账号", "register button label")

	var closed_count := [0]
	dialog.closed.connect(func() -> void: closed_count[0] += 1)
	dialog.open(client)
	_check(dialog.visible, "open shows dialog")
	_check(dialog._email_edit != null and dialog._password_edit != null, "text fields built")
	_check(dialog._password_edit.secret, "password field is secret")

	dialog.submit_login()
	_check(dialog.get_error_message() == "请输入邮箱和密码。", "empty credentials rejected")
	_check(dialog._error_panel.visible, "error banner shown on validation failure")
	dialog._email_edit.text = "not-an-email"
	dialog._password_edit.text = "secret"
	dialog.submit_login()
	_check(dialog.get_error_message() == "请输入有效的邮箱地址。", "invalid email rejected")
	dialog._email_edit.text = "alice@example.com"
	dialog._email_edit.text_changed.emit(dialog._email_edit.text)
	_check(dialog.get_error_message() == "", "typing clears error")

	var opened: Array = []
	dialog.open_url_handler = func(url: String) -> int:
		opened.append(url)
		return OK
	_check(
		dialog.resolve_forgot_password_url() == "https://example.test/dashboard",
		"default forgot url uses dashboard"
	)
	_check(
		dialog.resolve_register_url() == "https://example.test/dashboard",
		"default register url uses dashboard"
	)
	dialog._forgot_button.pressed.emit()
	dialog._register_button.pressed.emit()
	_check(
		opened == ["https://example.test/dashboard", "https://example.test/dashboard"],
		"forgot and register buttons open browser urls"
	)
	dialog.forgot_password_url = "https://example.test/forgot"
	dialog.register_url = "https://example.test/register"
	_check(dialog.open_forgot_password() == OK, "custom forgot url opens")
	_check(dialog.open_register() == OK, "custom register url opens")
	_check(opened[opened.size() - 2] == "https://example.test/forgot", "custom forgot url used")
	_check(opened[opened.size() - 1] == "https://example.test/register", "custom register url used")

	dialog.open_url_handler = func(_url: String) -> int: return ERR_CANT_OPEN
	_check(dialog.open_register() != OK, "browser failure returns error")
	_check(dialog.get_error_message().contains("无法打开浏览器"), "browser failure shows fallback message")

	var bare := LpClient.new()
	var bare_dialog := LpLoginDialog.new()
	root.add_child(bare_dialog)
	var bare_closed := [0]
	bare_dialog.closed.connect(func() -> void: bare_closed[0] += 1)
	bare_dialog.open(bare)
	_check(bare_dialog.resolve_register_url() == "", "missing base_url resolves empty url")
	_check(bare_dialog.open_forgot_password() != OK, "missing url returns error")
	_check(bare_dialog.get_error_message().contains("未配置网页地址"), "missing url error shown")
	bare_dialog.close()
	_check(not bare_dialog.visible and bare_closed[0] == 1, "close hides dialog and emits closed")

	dialog.close()
	_check(not dialog.visible and closed_count[0] == 1, "close hides dialog and emits closed")
	dialog.close()
	_check(closed_count[0] == 1, "close when hidden does not emit again")

	dialog.queue_free()
	bare_dialog.queue_free()
	bare.free()
	client.free()
	await process_frame


func _has_header_prefix(headers: PackedStringArray, prefix: String) -> bool:
	for header in headers:
		if header.begins_with(prefix):
			return true
	return false


func _test_modules() -> void:
	var client := LpClient.new()
	_check(client.account != null, "account module initialized")
	_check(client.mail != null, "mail module initialized")
	_check(client.chart != null, "chart module initialized")
	var missing: LpResult = await client.chart.upload(TEST_ROOT.path_join("missing.lpz"))
	_check(
		not missing.ok and missing.error.code == LpError.FILE_IO_ERROR,
		"chart upload missing file returns file_io_error"
	)
	var bad_name: LpResult = await client.chart.upload_bytes(PackedByteArray(), "chart.txt")
	_check(
		not bad_name.ok and bad_name.error.code == LpError.INVALID_ARGUMENT,
		"chart upload rejects non-lpz name"
	)
	client.free()


func _has_auth_header(headers: PackedStringArray) -> bool:
	for header in headers:
		if header.begins_with("Authorization:"):
			return true
	return false


func _test_request_without_tree() -> void:
	var client := LpClient.new()
	client.configure("https://example.test", "key123")
	var result: LpResult = await client.request_json(HTTPClient.METHOD_GET, "/api/account/me")
	_check(not result.ok, "request without tree fails")
	_check(result.error != null and result.error.code == LpError.NOT_CONFIGURED, "error is not_configured")
	var raw_result: LpResult = await client.request_raw(
		HTTPClient.METHOD_PUT,
		"/api/charts/upload",
		{"name": "a.lpz"},
		"application/octet-stream",
		PackedByteArray([1, 2, 3]),
		LpClient.AuthMode.TOKEN
	)
	_check(not raw_result.ok, "raw request without tree fails")
	_check(
		raw_result.error != null and raw_result.error.code == LpError.NOT_CONFIGURED,
		"raw request error is not_configured"
	)
	client.free()


func _cleanup_dir(path: String) -> void:
	if not DirAccess.dir_exists_absolute(path):
		return
	var dir := DirAccess.open(path)
	if dir == null:
		return
	dir.list_dir_begin()
	var entry := dir.get_next()
	while entry != "":
		var full := path.path_join(entry)
		if dir.current_is_dir():
			_cleanup_dir(full)
		else:
			DirAccess.remove_absolute(full)
		entry = dir.get_next()
	dir.list_dir_end()
	DirAccess.remove_absolute(path)
