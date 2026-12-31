class_name LpAccount
extends RefCounted

signal profile_updated(user: Dictionary)

## Owning client. Kept untyped to avoid a cyclic class reference with LpClient.
var client


func _init(p_client) -> void:
	client = p_client


func request_email_change_code(new_email: String) -> LpResult:
	return await client.request_json(
		HTTPClient.METHOD_POST,
		"/api/account/email-change/code",
		{},
		{"email": new_email},
		LpClient.AuthMode.TOKEN
	)


## Updates username and/or email. Changing email also requires the code sent by
## `request_email_change_code`. Empty fields are omitted from the request body.
func update_profile(username: String = "", email: String = "", code: String = "") -> LpResult:
	var body := {}
	if username != "":
		body["username"] = username
	if email != "":
		body["email"] = email
	if code != "":
		body["code"] = code
	var result: LpResult = await client.request_json(
		HTTPClient.METHOD_PATCH,
		"/api/account/me",
		{},
		body,
		LpClient.AuthMode.TOKEN
	)
	if result.ok and typeof(result.data) == TYPE_DICTIONARY:
		var user: Variant = result.data.get("user")
		if typeof(user) == TYPE_DICTIONARY:
			profile_updated.emit(user)
	return result


## Changes the password. The current token stays valid; other sessions are invalidated server-side.
func change_password(current_password: String, new_password: String) -> LpResult:
	return await client.request_json(
		HTTPClient.METHOD_PUT,
		"/api/account/password",
		{},
		{"currentPassword": current_password, "newPassword": new_password},
		LpClient.AuthMode.TOKEN
	)


## Returns `{version, config, updatedAt}`. Unsaved accounts return version 0 and config null.
func get_config() -> LpResult:
	return await client.request_json(
		HTTPClient.METHOD_GET,
		"/api/account/config",
		{},
		null,
		LpClient.AuthMode.TOKEN
	)


## Saves `config` (any JSON value) expecting `version` to match the server's current version.
## On mismatch the server returns 409 `version_conflict` with the current version in
## `result.error.details["version"]`; merge your changes and retry with that version.
func save_config(config: Variant, version: int) -> LpResult:
	return await client.request_json(
		HTTPClient.METHOD_PUT,
		"/api/account/config",
		{},
		{"version": version, "config": config},
		LpClient.AuthMode.TOKEN
	)
