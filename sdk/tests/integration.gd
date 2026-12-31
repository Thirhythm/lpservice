extends SceneTree

## Self-contained integration test using the in-process tests/mock_server.gd:
##   godot --headless --path . --script res://tests/integration.gd

const MockServer := preload("res://tests/mock_server.gd")
const MOCK_PORT := 39123
const TEST_ROOT := "user://lpservice_test_integration"
const API_KEY := "test-api-key"
const EMAIL := "alice@example.com"
const PASSWORD := "password123"

var _failures: Array[String] = []
var _base_url := ""


func _initialize() -> void:
	_run.call_deferred()


func _run() -> void:
	_cleanup_dir(TEST_ROOT)
	var mock := MockServer.new(MOCK_PORT)
	root.add_child(mock)
	await process_frame
	if not mock.listen_ok:
		_check(false, "mock server failed to listen on port %d" % MOCK_PORT)
		_finish(null, mock)
		return
	_base_url = mock.base_url

	var client := LpClient.new()
	client.configure(_base_url, API_KEY)
	client.auth.session_store.path = TEST_ROOT.path_join("session.json")
	client.asset.manifest_dir = TEST_ROOT.path_join("manifests")
	root.add_child(client)
	await process_frame

	await _test_auth(client)
	await _test_login_dialog(client)
	await _test_account(client)
	await _test_config(client)
	await _test_mails(client, mock)
	await _test_charts(client, mock)
	await _test_assets(client)
	await _test_credentials()
	await _test_retry(client, mock)
	await _test_non_idempotent_retry(client, mock)
	await _test_cancellation(client, mock)
	await _test_download_progress(client)
	await _test_verify_local(client)
	await _test_sync_concurrency(client, mock)
	await _test_sync_cancel(client)

	_finish(client, mock)


func _test_auth(client: LpClient) -> void:
	var bad_login: LpResult = await client.auth.login(EMAIL, "wrong-password")
	_check(not bad_login.ok and bad_login.error.code == LpError.INVALID_CREDENTIALS, "wrong password returns invalid_credentials")
	_check(bad_login.error.status == 401, "wrong password status 401")

	var banned: LpResult = await client.auth.login("banned@example.com", PASSWORD)
	_check(not banned.ok and banned.error.code == LpError.ACCOUNT_BANNED, "banned account code")
	_check(banned.error.details.has("bannedUntil") and banned.error.details["bannedUntil"] == null, "banned details preserved")

	var code_result: LpResult = await client.auth.register_code("new@example.com")
	_check(code_result.ok and bool(code_result.data.get("ok", false)), "register code ok")

	var bad_register: LpResult = await client.auth.register("bob", "new@example.com", "password123", "000000")
	_check(not bad_register.ok and bad_register.error.code == "invalid_code", "bad register code rejected")
	_check(int(bad_register.error.details.get("remainingAttempts", -1)) == 4, "invalid_code details preserved")

	var reg: LpResult = await client.auth.register("bob", "new@example.com", "password123", "123456")
	_check(reg.ok and client.token == "test-token-123", "register stores token")

	var logout_res: LpResult = await client.auth.logout()
	_check(logout_res.ok and client.token == "", "logout clears token")
	_check(not FileAccess.file_exists(client.auth.session_store.path), "logout removes session file")

	var login: LpResult = await client.auth.login(EMAIL, PASSWORD)
	_check(login.ok, "login ok")
	_check(client.is_authenticated(), "client authenticated after login")
	if not login.ok:
		return
	_check(str(login.data.get("token", "")) == "test-token-123", "login token")
	_check(str(login.data.get("user", {}).get("username", "")) == "alice", "login user")
	_check(FileAccess.file_exists(client.auth.session_store.path), "session file persisted")
	var session_bytes := FileAccess.get_file_as_bytes(client.auth.session_store.path)
	_check(
		not _bytes_contain(session_bytes, "test-token-123"),
		"session file does not contain token in plaintext"
	)

	var me: LpResult = await client.auth.me()
	_check(me.ok and str(me.data.get("user", {}).get("email", "")) == EMAIL, "me returns current user")

	var restored_client := LpClient.new()
	restored_client.configure(_base_url, API_KEY)
	restored_client.auth.session_store.path = client.auth.session_store.path
	root.add_child(restored_client)
	await process_frame
	_check(restored_client.auth.restore_session(), "restore_session returns true")
	_check(restored_client.token == "test-token-123", "restore_session sets token")
	var restored_me: LpResult = await restored_client.auth.me()
	_check(restored_me.ok, "me works with restored token")
	restored_client.queue_free()

	# Legacy plaintext session file is read, restored and re-saved encrypted.
	var legacy_path := TEST_ROOT.path_join("legacy_session.json")
	var legacy_file := FileAccess.open(legacy_path, FileAccess.WRITE)
	legacy_file.store_string(JSON.stringify({"token": "test-token-123", "user": {"username": "alice"}}))
	legacy_file.close()
	var legacy_client := LpClient.new()
	legacy_client.configure(_base_url, API_KEY)
	legacy_client.auth.session_store.path = legacy_path
	root.add_child(legacy_client)
	await process_frame
	_check(legacy_client.auth.restore_session(), "restore_session migrates legacy plaintext session")
	_check(legacy_client.token == "test-token-123", "legacy session token restored")
	_check(
		not _bytes_contain(FileAccess.get_file_as_bytes(legacy_path), "test-token-123"),
		"migrated session file is encrypted on disk"
	)
	var legacy_me: LpResult = await legacy_client.auth.me()
	_check(legacy_me.ok, "me works with migrated legacy token")
	legacy_client.queue_free()

	# Corrupt session file fails gracefully.
	var corrupt_path := TEST_ROOT.path_join("corrupt_session.json")
	var corrupt_file := FileAccess.open(corrupt_path, FileAccess.WRITE)
	corrupt_file.store_string("{broken encrypted data")
	corrupt_file.close()
	var corrupt_client := LpClient.new()
	corrupt_client.configure(_base_url, API_KEY)
	corrupt_client.auth.session_store.path = corrupt_path
	root.add_child(corrupt_client)
	await process_frame
	_check(not corrupt_client.auth.restore_session(), "restore_session returns false for corrupt session")
	_check(corrupt_client.token == "", "corrupt session does not restore token")
	corrupt_client.queue_free()


func _test_login_dialog(client: LpClient) -> void:
	var dialog := LpLoginDialog.new()
	root.add_child(dialog)
	var opened_urls: Array = []
	dialog.open_url_handler = func(url: String) -> int:
		opened_urls.append(url)
		return OK
	var failed: Array = []
	var succeeded: Array = []
	var closed_count := [0]
	dialog.login_failed.connect(func(error: LpError) -> void: failed.append(error))
	dialog.login_succeeded.connect(func(session: Dictionary) -> void: succeeded.append(session))
	dialog.closed.connect(func() -> void: closed_count[0] += 1)

	dialog.open(client)
	_check(dialog.visible, "dialog open shows overlay")
	dialog._forgot_button.pressed.emit()
	dialog._register_button.pressed.emit()
	_check(
		opened_urls.size() == 2
		and opened_urls[0] == _base_url + "/dashboard"
		and opened_urls[1] == _base_url + "/dashboard",
		"dialog forgot/register buttons open browser pages"
	)

	dialog._email_edit.text = EMAIL
	dialog._password_edit.text = "wrong-password"
	dialog.submit_login()
	_check(dialog.is_busy(), "dialog busy while login request is in flight")
	await _wait_until(func() -> bool: return not dialog.is_busy())
	_check(not dialog.is_busy(), "dialog busy cleared after failed login")
	_check(
		failed.size() == 1 and failed[0].code == LpError.INVALID_CREDENTIALS,
		"dialog emits login_failed with sdk error"
	)
	_check(dialog.visible, "dialog remains open after failed login")
	_check(
		dialog.get_error_message() == "邮箱或密码错误。",
		"dialog shows mapped login error, got %s" % dialog.get_error_message()
	)
	_check(dialog._login_button.text == "登录", "dialog restores login button after failure")
	_check(
		dialog._email_edit.editable and dialog._password_edit.editable,
		"dialog re-enables fields after failure"
	)

	dialog._password_edit.text = PASSWORD
	dialog.submit_login()
	await _wait_until(func() -> bool: return not dialog.is_busy())
	_check(not dialog.is_busy(), "dialog busy cleared after successful login")
	_check(succeeded.size() == 1, "dialog emits login_succeeded once")
	if succeeded.size() == 1:
		_check(str(succeeded[0].get("token", "")) == "test-token-123", "dialog emits login session token")
	_check(not dialog.visible, "dialog hides after successful login")
	_check(closed_count[0] == 1, "dialog emits closed after successful login")
	_check(client.is_authenticated() and client.token == "test-token-123", "dialog login authenticates client")
	_check(dialog._password_edit.text == "", "dialog clears password after successful login")
	_check(dialog.get_error_message() == "", "dialog clears error after successful login")

	dialog.open(client)
	_check(dialog.visible, "dialog can reopen after success")
	dialog.close()
	_check(not dialog.visible and closed_count[0] == 2, "manual close hides dialog and emits closed")
	dialog.queue_free()
	await process_frame


func _test_account(client: LpClient) -> void:
	var updated_users: Array = []
	var listener := func(user: Dictionary) -> void:
		updated_users.append(user)
	client.account.profile_updated.connect(listener)

	var username_res: LpResult = await client.account.update_profile("alice_new")
	_check(username_res.ok, "profile username update ok")
	if username_res.ok:
		_check(
			str(username_res.data.get("user", {}).get("username", "")) == "alice_new",
			"profile username updated"
		)
	_check(updated_users.size() == 1, "profile_updated emitted once, got %d" % updated_users.size())
	_check(client.token == "test-token-123", "profile update keeps token")

	var email_code: LpResult = await client.account.request_email_change_code("alice_new@example.com")
	_check(email_code.ok and bool(email_code.data.get("ok", false)), "email change code ok")

	var missing_code: LpResult = await client.account.update_profile("", "alice_new@example.com")
	_check(
		not missing_code.ok
		and (missing_code.error.code == "code_not_found" or missing_code.error.code == "invalid_code"),
		"email change without code rejected"
	)
	var wrong_code: LpResult = await client.account.update_profile(
		"", "alice_new@example.com", "000000"
	)
	_check(not wrong_code.ok and wrong_code.error.code == "invalid_code", "email change wrong code rejected")
	_check(
		int(wrong_code.error.details.get("remainingAttempts", -1)) == 4,
		"email change code details preserved"
	)

	var email_res: LpResult = await client.account.update_profile("", "alice_new@example.com", "123456")
	_check(email_res.ok, "email change with code ok")
	if email_res.ok:
		_check(
			str(email_res.data.get("user", {}).get("email", "")) == "alice_new@example.com",
			"email updated"
		)
		_check(
			str(email_res.data.get("user", {}).get("username", "")) == "alice_new",
			"username preserved after email update"
		)
	_check(updated_users.size() == 2, "profile_updated emitted twice, got %d" % updated_users.size())
	_check(client.token == "test-token-123", "email update keeps token")

	var wrong_password: LpResult = await client.account.change_password("wrong-password", PASSWORD)
	_check(
		not wrong_password.ok and wrong_password.error.code == "invalid_current_password",
		"wrong current password rejected"
	)
	_check(wrong_password.error.status == 400, "wrong current password status 400")

	var new_password := "newpassword456"
	var password_res: LpResult = await client.account.change_password(PASSWORD, new_password)
	_check(password_res.ok, "password change ok")
	_check(client.token == "test-token-123", "password change keeps current token")
	var me_after: LpResult = await client.auth.me()
	_check(
		me_after.ok and str(me_after.data.get("user", {}).get("email", "")) == "alice_new@example.com",
		"me works after profile and password changes"
	)
	var old_login: LpResult = await client.auth.login("alice_new@example.com", PASSWORD)
	_check(
		not old_login.ok and old_login.error.code == LpError.INVALID_CREDENTIALS,
		"old password rejected after change"
	)
	var relogin: LpResult = await client.auth.login("alice_new@example.com", new_password)
	_check(relogin.ok, "login with changed email and password ok")
	client.account.profile_updated.disconnect(listener)


func _test_config(client: LpClient) -> void:
	var initial: LpResult = await client.account.get_config()
	_check(initial.ok, "get_config ok")
	if initial.ok:
		_check(int(initial.data.get("version", -1)) == 0, "config initial version 0")
		_check(initial.data.has("config") and initial.data["config"] == null, "config initial config null")
		_check(initial.data.has("updatedAt") and initial.data["updatedAt"] == null, "config initial updatedAt null")

	var first: LpResult = await client.account.save_config({"theme": "dark", "modules": ["sympathy"]}, 0)
	_check(first.ok, "save_config version 0 ok")
	if first.ok:
		_check(int(first.data.get("version", -1)) == 1, "config version incremented to 1")
		_check(str(first.data.get("config", {}).get("theme", "")) == "dark", "saved config returned")
		_check(str(first.data.get("updatedAt", "")) != "", "config updatedAt returned")

	var stale: LpResult = await client.account.save_config({"theme": "light"}, 0)
	_check(not stale.ok and stale.error.code == "version_conflict", "stale config returns version_conflict")
	_check(stale.error.status == 409, "version_conflict status 409")
	_check(int(stale.error.details.get("version", -1)) == 1, "version_conflict details carry server version")

	var second: LpResult = await client.account.save_config(
		{"theme": "light"}, int(stale.error.details.get("version", 0))
	)
	_check(second.ok and int(second.data.get("version", -1)) == 2, "save with current version succeeds -> 2")
	_check(str(second.data["config"].get("theme", "")) == "light", "second config persisted")

	var third: LpResult = await client.account.save_config([1, "two", {"three": true}, null], 2)
	_check(third.ok and int(third.data.get("version", -1)) == 3, "array JSON config saved -> 3")
	_check(typeof(third.data.get("config")) == TYPE_ARRAY, "array config round-trips as array")
	_check(third.data["config"].size() == 4, "array config keeps elements")

	var null_config: LpResult = await client.account.save_config(null, 3)
	_check(null_config.ok and int(null_config.data.get("version", -1)) == 4, "null config saved -> 4")
	_check(
		null_config.data.has("config") and null_config.data["config"] == null,
		"null config round-trips"
	)


func _test_mails(client: LpClient, mock: Node) -> void:
	var list_res: LpResult = await client.mail.list()
	_check(list_res.ok, "mails list ok")
	if list_res.ok:
		var mails: Array = list_res.data.get("mails", [])
		_check(mails.size() == 2, "mails list has 2 mails, got %d" % mails.size())
		if mails.size() >= 1:
			_check(str(mails[0].get("id", "")) == "mail-1", "mail ordering preserved")
			_check(not bool(mails[0].get("read", true)), "mail initially unread")
	var list_entry := _find_last_request(mock, "GET", "/api/mails")
	_check(not list_entry.is_empty(), "mails request logged")
	if not list_entry.is_empty():
		var list_headers: Dictionary = list_entry["headers"]
		_check(str(list_headers.get("x-api-key", "")) == API_KEY, "mails sends api key")
		_check(
			str(list_headers.get("authorization", "")) == "Bearer test-token-123",
			"mails sends token"
		)

	var read_res: LpResult = await client.mail.mark_read("mail-1")
	_check(read_res.ok and bool(read_res.data.get("ok", false)), "mark mail read ok")
	_check(str(read_res.data.get("readAt", "")) != "", "mark mail read returns readAt")

	var list_after_read: LpResult = await client.mail.list()
	if list_after_read.ok:
		var mails: Array = list_after_read.data.get("mails", [])
		var found := false
		for mail in mails:
			if str(mail.get("id", "")) == "mail-1":
				found = true
				_check(bool(mail.get("read", false)), "mail-1 marked read in list")
				_check(mail.get("readAt") != null, "mail-1 readAt present")
		_check(found, "mail-1 still listed after read")

	var delete_res: LpResult = await client.mail.delete("mail-1")
	_check(delete_res.ok and bool(delete_res.data.get("ok", false)), "delete mail ok")
	var list_after_delete: LpResult = await client.mail.list()
	if list_after_delete.ok:
		var mails: Array = list_after_delete.data.get("mails", [])
		_check(
			mails.size() == 1 and str(mails[0].get("id", "")) == "mail-2",
			"deleted mail hidden from list"
		)

	var missing_read: LpResult = await client.mail.mark_read("missing-id")
	_check(
		not missing_read.ok and missing_read.error.code == "mail_not_found",
		"mark missing mail returns mail_not_found"
	)
	_check(missing_read.error.status == 404, "missing mail status 404")
	var missing_delete: LpResult = await client.mail.delete("missing-id")
	_check(
		not missing_delete.ok and missing_delete.error.code == "mail_not_found",
		"delete missing mail returns mail_not_found"
	)

	var keyless := LpClient.new()
	keyless.configure(_base_url, "", "test-token-123")
	root.add_child(keyless)
	await process_frame
	var keyless_list: LpResult = await keyless.mail.list()
	_check(
		not keyless_list.ok and keyless_list.error.is_unauthorized()
		and keyless_list.error.status == 401,
		"mails without api key rejected locally"
	)
	var token_only: LpResult = await keyless.request_json(
		HTTPClient.METHOD_GET, "/api/mails", {}, null, LpClient.AuthMode.TOKEN
	)
	_check(
		not token_only.ok and token_only.error.code == "unauthorized"
		and token_only.error.status == 401,
		"mock rejects mails without api key"
	)
	keyless.queue_free()


func _test_charts(client: LpClient, mock: Node) -> void:
	var list_res: LpResult = await client.chart.list_mine()
	_check(list_res.ok, "charts list_mine ok")
	if list_res.ok:
		var charts: Array = list_res.data.get("charts", [])
		_check(charts.size() == 1, "charts initial list has 1 chart, got %d" % charts.size())
		_check(int(list_res.data.get("skipped", -1)) == 0, "charts skipped is 0")
	var list_entry := _find_last_request(mock, "GET", "/api/charts/mine")
	if not list_entry.is_empty():
		var list_headers: Dictionary = list_entry["headers"]
		_check(not list_headers.has("x-api-key"), "charts request does not send api key")
		_check(
			str(list_headers.get("authorization", "")) == "Bearer test-token-123",
			"charts request sends token"
		)

	var chart_bytes := PackedByteArray([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x7f, 0x80, 0x0a])
	var local_path := TEST_ROOT.path_join("song.lpz")
	DirAccess.make_dir_recursive_absolute(TEST_ROOT)
	_write_bytes(local_path, chart_bytes)
	var upload_res: LpResult = await client.chart.upload(local_path)
	_check(upload_res.ok, "chart file upload ok")
	if upload_res.ok:
		_check(bool(upload_res.data.get("ok", false)), "upload response ok")
		_check(str(upload_res.data.get("name", "")) == "song.lpz", "upload keeps original name")
		_check(not bool(upload_res.data.get("renamed", true)), "first upload not renamed")
		_check(
			str(upload_res.data.get("path", "")) == "/SongPackages/Pending/song.lpz",
			"upload returns pending path"
		)
		_check(str(upload_res.data.get("title", "")) != "", "upload returns title")
	_check(mock.uploaded_chart_bytes == chart_bytes, "mock received exact raw bytes")
	_check(
		mock.uploaded_chart_content_length == chart_bytes.size(),
		"mock received exact Content-Length"
	)
	_check(mock.uploaded_chart_content_type == "application/octet-stream", "upload content type")
	_check(mock.uploaded_chart_name == "song.lpz", "mock recorded requested name")
	var upload_entry := _find_last_request(mock, "PUT", "/api/charts/upload")
	_check(not upload_entry.is_empty(), "upload request logged")
	if not upload_entry.is_empty():
		var upload_headers: Dictionary = upload_entry["headers"]
		var upload_query: Dictionary = upload_entry["query"]
		var duplicates: Array = upload_entry["duplicate_headers"]
		_check(
			int(upload_headers.get("content-length", "-1")) == chart_bytes.size(),
			"request Content-Length header matches"
		)
		_check(
			str(upload_headers.get("content-type", "")) == "application/octet-stream",
			"request Content-Type is octet-stream"
		)
		_check(str(upload_query.get("name", "")) == "song.lpz", "upload query name sent")
		_check(not duplicates.has("content-length"), "no duplicate Content-Length header")

	var renamed_res: LpResult = await client.chart.upload_bytes(chart_bytes, "song.lpz")
	_check(renamed_res.ok, "duplicate chart upload ok")
	if renamed_res.ok:
		_check(bool(renamed_res.data.get("renamed", false)), "duplicate upload marked renamed")
		_check(str(renamed_res.data.get("name", "")) == "song (1).lpz", "renamed name song (1).lpz")

	var list_after: LpResult = await client.chart.list_mine()
	if list_after.ok:
		var charts: Array = list_after.data.get("charts", [])
		_check(charts.size() == 3, "charts list grows to 3, got %d" % charts.size())

	var remove_target := "/SongPackages/Pending/song.lpz"
	var remove_res: LpResult = await client.chart.remove(remove_target)
	_check(remove_res.ok and bool(remove_res.data.get("ok", false)), "chart remove ok")
	var list_after_remove: LpResult = await client.chart.list_mine()
	if list_after_remove.ok:
		var charts: Array = list_after_remove.data.get("charts", [])
		_check(charts.size() == 2, "chart removed from list, got %d" % charts.size())
		for chart in charts:
			_check(str(chart.get("path", "")) != remove_target, "removed chart not in list")
	var remove_missing: LpResult = await client.chart.remove("/SongPackages/Pending/missing.lpz")
	_check(
		not remove_missing.ok and remove_missing.error.code == "chart_not_found",
		"remove missing chart returns chart_not_found"
	)

	var missing_file: LpResult = await client.chart.upload(TEST_ROOT.path_join("missing.lpz"))
	_check(
		not missing_file.ok and missing_file.error.code == LpError.FILE_IO_ERROR,
		"missing chart file returns file_io_error"
	)
	var bad_path := TEST_ROOT.path_join("not_a_chart.txt")
	_write_bytes(bad_path, "hello".to_utf8_buffer())
	var bad_ext: LpResult = await client.chart.upload(bad_path)
	_check(
		not bad_ext.ok and bad_ext.error.code == LpError.INVALID_ARGUMENT,
		"non-lpz chart rejected locally"
	)
	var bad_bytes_name: LpResult = await client.chart.upload_bytes(chart_bytes, "folder/song.lpz")
	_check(
		not bad_bytes_name.ok and bad_bytes_name.error.code == LpError.INVALID_ARGUMENT,
		"chart name with slash rejected"
	)

	var keyless := LpClient.new()
	keyless.configure(_base_url, "", "test-token-123")
	root.add_child(keyless)
	await process_frame
	var keyless_list: LpResult = await keyless.chart.list_mine()
	_check(keyless_list.ok, "charts list works without api key")
	var keyless_upload: LpResult = await keyless.chart.upload_bytes(chart_bytes, "keyless.lpz")
	_check(keyless_upload.ok, "charts upload works without api key")
	keyless.queue_free()


func _find_last_request(mock: Node, method: String, path: String) -> Dictionary:
	var log: Array = mock.request_log
	for index in range(log.size() - 1, -1, -1):
		var entry: Dictionary = log[index]
		if str(entry.get("method", "")) == method and str(entry.get("path", "")) == path:
			return entry
	return {}


func _write_bytes(path: String, data: PackedByteArray) -> void:
	var file := FileAccess.open(path, FileAccess.WRITE)
	if file != null:
		file.store_buffer(data)
		file.close()


func _test_assets(client: LpClient) -> void:
	var manifest: LpResult = await client.asset.fetch_manifest("sympathy")
	_check(manifest.ok, "fetch_manifest ok")
	if not manifest.ok:
		return
	var files: Array = manifest.data.get("files", [])
	_check(files.size() == 2, "manifest has 2 files")
	if files.size() == 2:
		_check(str(files[0].get("name", "")) == "a.txt", "manifest sorted by name")
		_check(str(files[0].get("sha256", "")) != "", "manifest includes sha256")
		_check(str(files[0].get("url", "")).begins_with(_base_url), "manifest includes download url")

	var install_dir := TEST_ROOT.path_join("install")
	var progress_events: Array = []
	client.asset.sync_progress.connect(func(module, completed, total, file_name):
		progress_events.append([module, completed, total, file_name])
	)

	var sync1: LpResult = await client.asset.sync("sympathy", install_dir)
	_check(sync1.ok, "first sync ok")
	if sync1.ok:
		_check(sync1.data["updated"].size() == 2 and int(sync1.data["unchanged"]) == 0, "first sync updates 2 files")
		_check(sync1.data["obsolete"].is_empty(), "no obsolete files")
	_check(
		_read_file_bytes(install_dir.path_join("a.txt")) == "hello lpservice\n".to_utf8_buffer(),
		"a.txt content matches"
	)
	_check(_read_file_bytes(install_dir.path_join("b.bin")) == _expected_b_bytes(), "b.bin content matches")
	_check(not FileAccess.file_exists(install_dir.path_join("a.txt.part")), "no .part file left")
	_check(progress_events.size() == 3, "progress emitted initial + 2 files, got %d" % progress_events.size())

	var sync2: LpResult = await client.asset.sync("sympathy", install_dir)
	_check(sync2.ok and sync2.data["updated"].is_empty() and int(sync2.data["unchanged"]) == 2, "second sync skips unchanged")

	_write_file(install_dir.path_join("a.txt"), "corrupted")
	var sync3: LpResult = await client.asset.sync("sympathy", install_dir)
	_check(
		sync3.ok and sync3.data["updated"] == ["a.txt"] and int(sync3.data["unchanged"]) == 1,
		"modified local file re-downloaded"
	)
	_check(
		_read_file_bytes(install_dir.path_join("a.txt")) == "hello lpservice\n".to_utf8_buffer(),
		"a.txt restored"
	)

	var broken_dir := TEST_ROOT.path_join("broken")
	var sync_bad: LpResult = await client.asset.sync("broken", broken_dir)
	_check(not sync_bad.ok and sync_bad.error.code == LpError.CHECKSUM_MISMATCH, "checksum mismatch detected")
	_check(not FileAccess.file_exists(broken_dir.path_join("bad.txt")), "bad file not installed")
	_check(not FileAccess.file_exists(broken_dir.path_join("bad.txt.part")), "bad .part cleaned up")
	if sync_bad.error != null:
		_check(sync_bad.error.details.has("expected") and sync_bad.error.details.has("actual"), "mismatch details present")


func _test_credentials() -> void:
	var no_key := LpClient.new()
	no_key.configure(_base_url, "")
	root.add_child(no_key)
	await process_frame
	var no_key_res: LpResult = await no_key.asset.fetch_manifest("sympathy")
	_check(
		not no_key_res.ok and no_key_res.error.is_unauthorized() and no_key_res.error.status == 401,
		"missing api key rejected locally"
	)
	no_key.queue_free()

	var wrong_key := LpClient.new()
	wrong_key.configure(_base_url, "wrong-key")
	root.add_child(wrong_key)
	await process_frame
	var wrong_key_res: LpResult = await wrong_key.asset.fetch_manifest("sympathy")
	_check(
		not wrong_key_res.ok and wrong_key_res.error.code == "unauthorized" and wrong_key_res.error.status == 401,
		"server rejects wrong api key"
	)
	wrong_key.queue_free()


func _test_retry(client: LpClient, mock: Node) -> void:
	var old_max_retries := client.max_retries
	var old_base := client.retry_base_delay_sec
	var old_max_delay := client.retry_max_delay_sec
	var old_non_idempotent := client.retry_non_idempotent
	client.max_retries = 3
	client.retry_base_delay_sec = 0.002
	client.retry_max_delay_sec = 0.02
	client.retry_non_idempotent = false

	mock.reset_stats()
	var flaky: LpResult = await client.request_json(HTTPClient.METHOD_GET, "/api/test/flaky")
	_check(flaky.ok, "transient 500 retried until success")
	_check(mock.flaky_hits == 3, "flaky endpoint hit 3 times, got %d" % mock.flaky_hits)

	mock.reset_stats()
	var maintenance: LpResult = await client.request_json(HTTPClient.METHOD_GET, "/api/test/maintenance")
	_check(
		not maintenance.ok and maintenance.error.code == LpError.SERVICE_MAINTENANCE,
		"service_maintenance error preserved"
	)
	_check(mock.maintenance_hits == 1, "service_maintenance not retried, hits=%d" % mock.maintenance_hits)

	mock.reset_stats()
	var dropped: LpResult = await client.request_json(HTTPClient.METHOD_GET, "/api/test/drop_once")
	_check(dropped.ok, "transport drop retried until success")
	_check(mock.drop_once_hits == 2, "drop_once hit 2 times, got %d" % mock.drop_once_hits)

	mock.reset_stats()
	mock.retry_after_seconds = 0.12
	client.retry_base_delay_sec = 0.001
	client.retry_max_delay_sec = 1.0
	var started := Time.get_ticks_msec()
	var limited: LpResult = await client.request_json(HTTPClient.METHOD_GET, "/api/test/rate_limited")
	var elapsed := Time.get_ticks_msec() - started
	_check(limited.ok, "429 rate limit retried until success")
	_check(mock.rate_limit_hits == 2, "rate limited endpoint hit 2 times, got %d" % mock.rate_limit_hits)
	_check(elapsed >= 100, "Retry-After delay honored, elapsed=%dms" % elapsed)

	client.max_retries = old_max_retries
	client.retry_base_delay_sec = old_base
	client.retry_max_delay_sec = old_max_delay
	client.retry_non_idempotent = old_non_idempotent


func _test_non_idempotent_retry(client: LpClient, mock: Node) -> void:
	var old_max_retries := client.max_retries
	var old_base := client.retry_base_delay_sec
	var old_max_delay := client.retry_max_delay_sec
	var old_non_idempotent := client.retry_non_idempotent
	client.max_retries = 3
	client.retry_base_delay_sec = 0.002
	client.retry_max_delay_sec = 0.02

	mock.reset_stats()
	client.retry_non_idempotent = false
	var post_result: LpResult = await client.request_json(
		HTTPClient.METHOD_POST, "/api/test/flaky_post", {}, {"value": 1}
	)
	_check(not post_result.ok and post_result.error.status == 500, "POST failure surfaced by default")
	_check(mock.flaky_post_hits == 1, "POST not retried by default, hits=%d" % mock.flaky_post_hits)

	mock.reset_stats()
	client.retry_non_idempotent = true
	var post_retry: LpResult = await client.request_json(
		HTTPClient.METHOD_POST, "/api/test/flaky_post", {}, {"value": 1}
	)
	_check(post_retry.ok, "POST retried when retry_non_idempotent is enabled")
	_check(mock.flaky_post_hits == 3, "POST retried 3 times total, got %d" % mock.flaky_post_hits)

	client.max_retries = old_max_retries
	client.retry_base_delay_sec = old_base
	client.retry_max_delay_sec = old_max_delay
	client.retry_non_idempotent = old_non_idempotent


func _test_cancellation(client: LpClient, mock: Node) -> void:
	var old_max_retries := client.max_retries
	var old_base := client.retry_base_delay_sec
	var old_max_delay := client.retry_max_delay_sec

	# Cancel an in-flight JSON request via cancel_all_requests().
	mock.reset_stats()
	var state := {"done": false, "result": null}
	_start_request_json(client, state, "/api/test/slow?delay_ms=3000")
	await _wait_for_active_requests(client, 1)
	_check(not bool(state["done"]), "slow request still pending before cancel")
	_check(client.get_active_request_count() == 1, "one active request registered")
	var cancelled_count: int = client.cancel_all_requests()
	_check(cancelled_count == 1, "cancel_all_requests reports one request, got %d" % cancelled_count)
	var finished := await _wait_state_done(state, 120)
	_check(finished, "cancelled request completes promptly")
	var result: LpResult = state["result"]
	_check(
		result != null and not result.ok and result.error.code == LpError.CANCELLED,
		"cancelled request returns CANCELLED"
	)
	_check(client.get_active_request_count() == 0, "cancelled request unregistered")

	# Cancel through an LpCancelToken.
	mock.reset_stats()
	var token := LpCancelToken.new()
	var token_state := {"done": false, "result": null}
	_start_request_json(client, token_state, "/api/test/slow?delay_ms=3000", token)
	await _wait_for_active_requests(client, 1)
	token.cancel()
	finished = await _wait_state_done(token_state, 120)
	_check(finished, "token-cancelled request completes promptly")
	var token_result: LpResult = token_state["result"]
	_check(
		token_result != null and not token_result.ok and token_result.error.code == LpError.CANCELLED,
		"cancel token returns CANCELLED"
	)

	var pre_cancelled := LpCancelToken.new()
	pre_cancelled.cancel()
	var pre_result: LpResult = await client.request_json(
		HTTPClient.METHOD_GET,
		"/api/test/slow",
		{},
		null,
		LpClient.AuthMode.NONE,
		-1.0,
		pre_cancelled
	)
	_check(
		not pre_result.ok and pre_result.error.code == LpError.CANCELLED,
		"pre-cancelled token returns CANCELLED immediately"
	)

	# Cancel while waiting in retry backoff: no further attempt should be sent.
	mock.reset_stats()
	client.max_retries = 3
	client.retry_base_delay_sec = 0.5
	client.retry_max_delay_sec = 0.5
	var retry_state := {"done": false, "result": null}
	_start_request_json(client, retry_state, "/api/test/flaky")
	await _wait_for_mock_hits(mock, "flaky_hits", 1)
	await process_frame
	await process_frame
	client.cancel_all_requests()
	finished = await _wait_state_done(retry_state, 120)
	_check(finished, "cancel during retry backoff completes promptly")
	var retry_result: LpResult = retry_state["result"]
	_check(
		retry_result != null and not retry_result.ok and retry_result.error.code == LpError.CANCELLED,
		"cancel during retry backoff returns CANCELLED"
	)
	_check(mock.flaky_hits == 1, "cancelled retry sends no further attempt, hits=%d" % mock.flaky_hits)

	# Cancel an in-flight download.
	mock.reset_stats()
	client.max_retries = 3
	client.retry_base_delay_sec = 0.01
	client.retry_max_delay_sec = 0.05
	var download_state := {"done": false, "result": null}
	var cancel_dest := TEST_ROOT.path_join("cancel_download.bin")
	_start_download(client, download_state, _base_url + "/files/p1.bin?delay_ms=3000", cancel_dest)
	await _wait_for_request_path(mock, "/files/p1.bin")
	client.cancel_all_requests()
	finished = await _wait_state_done(download_state, 120)
	_check(finished, "cancelled download completes promptly")
	var download_result: LpResult = download_state["result"]
	_check(
		download_result != null and not download_result.ok and download_result.error.code == LpError.CANCELLED,
		"cancelled download returns CANCELLED"
	)
	_check(_count_request_path(mock, "/files/p1.bin") == 1, "cancelled download is not retried")

	client.max_retries = old_max_retries
	client.retry_base_delay_sec = old_base
	client.retry_max_delay_sec = old_max_delay


func _test_download_progress(client: LpClient) -> void:
	var events: Array = []
	var listener := func(downloaded: int, total: int) -> void:
		events.append([downloaded, total])
	client.download_progress.connect(listener)
	var dest := TEST_ROOT.path_join("download_progress.bin")
	var result: LpResult = await client.download_file(
		_base_url + "/files/large.bin?chunk_size=8192&chunk_delay_ms=15", dest
	)
	client.download_progress.disconnect(listener)
	_check(result.ok, "streamed large download ok")
	var expected_size := 131072
	_check(_read_file_bytes(dest).size() == expected_size, "large download size matches")
	_check(
		client.get_downloaded_bytes() == expected_size,
		"get_downloaded_bytes returns size, got %d" % client.get_downloaded_bytes()
	)
	var saw_intermediate := false
	var saw_final := false
	for event in events:
		var downloaded := int(event[0])
		var total := int(event[1])
		if total == expected_size and downloaded > 0 and downloaded < expected_size:
			saw_intermediate = true
		if downloaded == expected_size and total == expected_size:
			saw_final = true
	_check(events.size() >= 2, "download_progress emitted multiple events, got %d" % events.size())
	_check(saw_intermediate, "download_progress observed partial bytes")
	_check(saw_final, "download_progress observed final byte count")

	var file_events: Array = []
	var file_listener := func(module: String, file_name: String, downloaded: int, total: int) -> void:
		file_events.append([module, file_name, downloaded, total])
	client.asset.file_download_progress.connect(file_listener)
	var dir := TEST_ROOT.path_join("large_install")
	var sync_result: LpResult = await client.asset.sync("large", dir)
	client.asset.file_download_progress.disconnect(file_listener)
	_check(sync_result.ok, "large module sync ok")
	if sync_result.ok:
		_check(sync_result.data["updated"] == ["large.bin"], "large module updates large.bin")
	var saw_file_final := false
	var saw_file_intermediate := false
	for event in file_events:
		if str(event[1]) != "large.bin":
			continue
		var downloaded := int(event[2])
		var total := int(event[3])
		if total == expected_size and downloaded > 0 and downloaded < expected_size:
			saw_file_intermediate = true
		if downloaded == expected_size and total == expected_size:
			saw_file_final = true
	_check(saw_file_final, "file_download_progress reported final bytes")
	_check(saw_file_intermediate, "file_download_progress reported partial bytes")


func _test_verify_local(client: LpClient) -> void:
	var dir := TEST_ROOT.path_join("verify_install")
	var first: LpResult = await client.asset.sync("sympathy", dir)
	_check(first.ok, "verify_local setup sync ok")
	var original := "hello lpservice\n".to_utf8_buffer()
	var tampered := "HELLO lpservice\n".to_utf8_buffer()
	_check(original.size() == tampered.size(), "tamper fixture has same size")
	_write_file(dir.path_join("a.txt"), tampered.get_string_from_utf8())

	var normal: LpResult = await client.asset.sync("sympathy", dir)
	_check(
		normal.ok and normal.data["updated"].is_empty() and int(normal.data["unchanged"]) == 2,
		"normal sync skips same-size tampered file"
	)
	var verified: LpResult = await client.asset.sync("sympathy", dir, true)
	_check(verified.ok, "verify_local sync ok")
	if verified.ok:
		_check(verified.data["updated"] == ["a.txt"], "verify_local detects same-size corruption")
		_check(int(verified.data["unchanged"]) == 1, "verify_local leaves unchanged file alone")
	_check(_read_file_bytes(dir.path_join("a.txt")) == original, "verify_local restores a.txt")


func _test_sync_concurrency(client: LpClient, mock: Node) -> void:
	var old_max := client.asset.max_concurrent_downloads
	client.asset.max_concurrent_downloads = 2
	mock.reset_stats()
	mock.parallel_delay_ms = 120

	var updated_events: Array = []
	var listener := func(_module: String, file_name: String, _path: String) -> void:
		updated_events.append(file_name)
	client.asset.file_updated.connect(listener)
	var dir := TEST_ROOT.path_join("parallel_install")
	var result: LpResult = await client.asset.sync("parallel", dir)
	client.asset.file_updated.disconnect(listener)

	_check(result.ok, "parallel sync ok")
	if result.ok:
		_check(result.data["updated"].size() == 4, "parallel sync updates 4 files")
		_check(
			result.data["updated"] == ["p1.bin", "p2.bin", "p3.bin", "p4.bin"],
			"parallel updated list is sorted deterministically"
		)
		_check(int(result.data["unchanged"]) == 0, "parallel unchanged is 0")
		_check(int(result.data["total"]) == 4, "parallel total is 4")
		for name in ["p1.bin", "p2.bin", "p3.bin", "p4.bin"]:
			_check(FileAccess.file_exists(dir.path_join(name)), "parallel file installed: %s" % name)
	_check(updated_events.size() == 4, "file_updated emitted 4 times, got %d" % updated_events.size())
	_check(
		mock.peak_active_delayed_requests > 1,
		"downloads run in parallel, peak=%d" % mock.peak_active_delayed_requests
	)
	_check(
		mock.peak_active_delayed_requests <= 2,
		"download concurrency bounded at 2, peak=%d" % mock.peak_active_delayed_requests
	)
	client.asset.max_concurrent_downloads = old_max


func _test_sync_cancel(client: LpClient) -> void:
	var dir := TEST_ROOT.path_join("cancel_install")
	var state := {"done": false, "result": null}
	_start_sync(client, state, "slow", dir)
	var saw_part := false
	var waited := 0
	while waited < 300:
		if _dir_has_part_file(dir):
			saw_part = true
			break
		await process_frame
		waited += 1
	_check(saw_part, "slow sync created a .part file before cancel")
	_check(client.asset.is_syncing(), "asset reports syncing while in flight")
	client.asset.cancel_sync()
	var finished := await _wait_state_done(state, 300)
	_check(finished, "cancelled sync completes promptly")
	var result: LpResult = state["result"]
	_check(
		result != null and not result.ok and result.error.code == LpError.CANCELLED,
		"sync cancel returns CANCELLED"
	)
	_check(not _dir_has_part_file(dir), "sync cancel cleans up .part files")
	_check(not FileAccess.file_exists(dir.path_join("s1.bin")), "cancelled s1.bin not installed")
	_check(not FileAccess.file_exists(dir.path_join("s2.bin")), "cancelled s2.bin not installed")
	_check(not client.asset.is_syncing(), "asset no longer syncing after cancel")
	_check(client.get_active_request_count() == 0, "no active requests after sync cancel")


func _start_request_json(
	client: LpClient,
	state: Dictionary,
	path: String,
	cancel_token: Variant = null
) -> void:
	var result: LpResult = await client.request_json(
		HTTPClient.METHOD_GET, path, {}, null, LpClient.AuthMode.NONE, -1.0, cancel_token
	)
	state["result"] = result
	state["done"] = true


func _start_download(
	client: LpClient,
	state: Dictionary,
	url: String,
	dest_path: String
) -> void:
	var result: LpResult = await client.download_file(url, dest_path)
	state["result"] = result
	state["done"] = true


func _start_sync(client: LpClient, state: Dictionary, module: String, install_dir: String) -> void:
	var result: LpResult = await client.asset.sync(module, install_dir)
	state["result"] = result
	state["done"] = true


func _wait_until(predicate: Callable, max_frames: int = 240) -> bool:
	var waited := 0
	while not bool(predicate.call()) and waited < max_frames:
		await process_frame
		waited += 1
	return bool(predicate.call())


func _wait_state_done(state: Dictionary, max_frames: int = 180) -> bool:
	var waited := 0
	while not bool(state["done"]) and waited < max_frames:
		await process_frame
		waited += 1
	return bool(state["done"])


func _wait_for_active_requests(client: LpClient, minimum: int, max_frames: int = 120) -> void:
	var waited := 0
	while client.get_active_request_count() < minimum and waited < max_frames:
		await process_frame
		waited += 1


func _wait_for_mock_hits(mock: Node, property: String, minimum: int, max_frames: int = 120) -> void:
	var waited := 0
	while int(mock.get(property)) < minimum and waited < max_frames:
		await process_frame
		waited += 1


func _wait_for_request_path(mock: Node, path: String, max_frames: int = 120) -> void:
	var waited := 0
	while _count_request_path(mock, path) == 0 and waited < max_frames:
		await process_frame
		waited += 1


func _count_request_path(mock: Node, path: String) -> int:
	var count := 0
	var log: Array = mock.request_log
	for entry in log:
		if str(entry.get("path", "")) == path:
			count += 1
	return count


func _dir_has_part_file(dir_path: String) -> bool:
	if not DirAccess.dir_exists_absolute(dir_path):
		return false
	var dir := DirAccess.open(dir_path)
	if dir == null:
		return false
	dir.list_dir_begin()
	var entry := dir.get_next()
	while entry != "":
		if not dir.current_is_dir() and entry.ends_with(".part"):
			dir.list_dir_end()
			return true
		entry = dir.get_next()
	dir.list_dir_end()
	return false


func _finish(client: Node, mock: Node) -> void:
	if client != null:
		client.queue_free()
	if mock != null:
		mock.queue_free()
	_cleanup_dir(TEST_ROOT)
	if _failures.is_empty():
		print("INTEGRATION PASS")
		quit(0)
	else:
		for item in _failures:
			printerr("FAIL: " + item)
		print("INTEGRATION FAILED (%d)" % _failures.size())
		quit(1)


func _check(condition: bool, message: String) -> void:
	if not condition:
		_failures.append(message)


func _bytes_contain(bytes: PackedByteArray, needle: String) -> bool:
	return bytes.hex_encode().contains(needle.to_utf8_buffer().hex_encode())


func _expected_b_bytes() -> PackedByteArray:
	var bytes := PackedByteArray()
	for repeat in range(4):
		for value in range(256):
			bytes.append(value)
	return bytes


func _read_file_bytes(path: String) -> PackedByteArray:
	if not FileAccess.file_exists(path):
		return PackedByteArray()
	var file := FileAccess.open(path, FileAccess.READ)
	if file == null:
		return PackedByteArray()
	var data := file.get_buffer(file.get_length())
	file.close()
	return data


func _write_file(path: String, text: String) -> void:
	var file := FileAccess.open(path, FileAccess.WRITE)
	if file != null:
		file.store_string(text)
		file.close()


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
