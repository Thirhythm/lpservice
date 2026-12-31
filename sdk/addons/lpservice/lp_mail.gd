class_name LpMail
extends RefCounted

## Owning client. Kept untyped to avoid a cyclic class reference with LpClient.
var client


func _init(p_client) -> void:
	client = p_client


## Lists the current account's visible, non-expired mails (`{mails: [...]}`).
## Regular user sessions need both the API key and the account token.
func list() -> LpResult:
	return await client.request_json(
		HTTPClient.METHOD_GET,
		"/api/mails",
		{},
		null,
		LpClient.AuthMode.BOTH
	)


func mark_read(id: Variant) -> LpResult:
	return await client.request_json(
		HTTPClient.METHOD_POST,
		"/api/mails/%s/read" % str(id).uri_encode(),
		{},
		null,
		LpClient.AuthMode.BOTH
	)


func delete(id: Variant) -> LpResult:
	return await client.request_json(
		HTTPClient.METHOD_DELETE,
		"/api/mails/%s" % str(id).uri_encode(),
		{},
		null,
		LpClient.AuthMode.BOTH
	)
