class_name LpError
extends RefCounted

const UNAUTHORIZED := "unauthorized"
const INVALID_CREDENTIALS := "invalid_credentials"
const ACCOUNT_BANNED := "account_banned"
const FORBIDDEN := "forbidden"
const SERVICE_MAINTENANCE := "service_maintenance"
const INVALID_RESPONSE := "invalid_response"
const NETWORK_ERROR := "network_error"
const TIMEOUT := "timeout"
const FILE_IO_ERROR := "file_io_error"
const CHECKSUM_MISMATCH := "checksum_mismatch"
const NOT_CONFIGURED := "not_configured"
const INVALID_ARGUMENT := "invalid_argument"
const CANCELLED := "cancelled"
const DECRYPTION_ERROR := "decryption_error"
const UNKNOWN := "unknown"

var code: String
var message: String
var status: int
var details: Dictionary


func _init(p_code: String = UNKNOWN, p_message: String = "", p_status: int = 0, p_details: Dictionary = {}) -> void:
	code = p_code
	message = p_message
	status = p_status
	details = p_details


## Builds an error from a non-2xx lpservice response `{ "error", "message", ... }`.
## Extra fields (e.g. `retryAfterSeconds`, `bannedUntil`, `version`) are kept in `details`.
static func from_response(http_status: int, body: Variant) -> LpError:
	var parsed_code := "http_%d" % http_status
	var parsed_message := "request failed with HTTP %d" % http_status
	var extra := {}
	if typeof(body) == TYPE_DICTIONARY:
		var dict: Dictionary = body
		var body_code: Variant = dict.get("error")
		if typeof(body_code) == TYPE_STRING and body_code != "":
			parsed_code = body_code
		var body_message: Variant = dict.get("message")
		if typeof(body_message) == TYPE_STRING and body_message != "":
			parsed_message = body_message
		for key in dict.keys():
			if key != "error" and key != "message":
				extra[key] = dict[key]
	return LpError.new(parsed_code, parsed_message, http_status, extra)


static func transport(p_code: String, p_message: String, p_details: Dictionary = {}) -> LpError:
	return LpError.new(p_code, p_message, 0, p_details)


func is_unauthorized() -> bool:
	return status == 401 or code == UNAUTHORIZED


func is_maintenance() -> bool:
	return code == SERVICE_MAINTENANCE or status == 503


func is_cancelled() -> bool:
	return code == CANCELLED


func is_decryption_error() -> bool:
	return code == DECRYPTION_ERROR


func _to_string() -> String:
	if status > 0:
		return "LpError(%s, HTTP %d): %s" % [code, status, message]
	return "LpError(%s): %s" % [code, message]
