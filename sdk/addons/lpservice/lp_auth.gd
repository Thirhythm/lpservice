class_name LpAuth
extends RefCounted

signal logged_in(session: Dictionary)
signal logged_out

## Owning client. Kept untyped to avoid a cyclic class reference with LpClient.
var client
var session_store: LpSessionStore


func _init(p_client) -> void:
	client = p_client
	session_store = LpSessionStore.new()


## Loads a saved token into `client.token`. The server is the authority on expiry.
func restore_session() -> bool:
	var loaded := session_store.load_session()
	if not loaded.ok:
		return false
	var session: Dictionary = loaded.data
	var saved_token := str(session.get("token", ""))
	if saved_token == "":
		return false
	client.token = saved_token
	return true


func clear_session() -> void:
	client.token = ""
	session_store.clear_session()
	logged_out.emit()


func login(email: String, password: String) -> LpResult:
	var result: LpResult = await client.request_json(
		HTTPClient.METHOD_POST,
		"/api/account/login",
		{},
		{"email": email, "password": password},
		LpClient.AuthMode.NONE
	)
	return _apply_session(result)


func register_code(email: String) -> LpResult:
	return await client.request_json(
		HTTPClient.METHOD_POST,
		"/api/account/register/code",
		{},
		{"email": email},
		LpClient.AuthMode.NONE
	)


func register(username: String, email: String, password: String, code: String) -> LpResult:
	var result: LpResult = await client.request_json(
		HTTPClient.METHOD_POST,
		"/api/account/register",
		{},
		{"username": username, "email": email, "password": password, "code": code},
		LpClient.AuthMode.NONE
	)
	return _apply_session(result)


func request_password_reset_code(email: String) -> LpResult:
	return await client.request_json(
		HTTPClient.METHOD_POST,
		"/api/account/password-reset/code",
		{},
		{"email": email},
		LpClient.AuthMode.NONE
	)


func reset_password(email: String, code: String, new_password: String) -> LpResult:
	return await client.request_json(
		HTTPClient.METHOD_POST,
		"/api/account/password-reset",
		{},
		{"email": email, "code": code, "newPassword": new_password},
		LpClient.AuthMode.NONE
	)


func me() -> LpResult:
	return await client.request_json(
		HTTPClient.METHOD_GET,
		"/api/account/me",
		{},
		null,
		LpClient.AuthMode.TOKEN
	)


func logout() -> LpResult:
	var result: LpResult = await client.request_json(
		HTTPClient.METHOD_POST,
		"/api/account/logout",
		{},
		null,
		LpClient.AuthMode.TOKEN
	)
	if result.ok or (result.error != null and result.error.is_unauthorized()):
		clear_session()
	return result


func _apply_session(result: LpResult) -> LpResult:
	if not result.ok:
		return result
	if typeof(result.data) != TYPE_DICTIONARY:
		return LpResult.failure(LpError.new(
			LpError.INVALID_RESPONSE,
			"session response is not a JSON object"
		))
	var session: Dictionary = result.data
	var new_token := str(session.get("token", ""))
	if new_token == "":
		return LpResult.failure(LpError.new(
			LpError.INVALID_RESPONSE,
			"session response did not contain a token"
		))
	client.token = new_token
	var stored := session_store.save_session(session)
	if not stored.ok:
		push_warning("LpAuth: failed to persist session: %s" % stored.error.message)
	logged_in.emit(session)
	return result
