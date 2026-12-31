class_name LpClient
extends Node

## Which credentials are attached to a request.
## lpservice separates the service-level API key from the account token:
## - public account endpoints: NONE
## - self account endpoints: TOKEN
## - /api/download and /api/sha256: API_KEY (account token does not replace it)
## - mails and other endpoints for regular users: BOTH
enum AuthMode { NONE, API_KEY, TOKEN, BOTH }

const DEFAULT_TIMEOUT_SEC := 15.0
const DEFAULT_MAX_RETRIES := 2
const DEFAULT_RETRY_BASE_DELAY_SEC := 0.5
const DEFAULT_RETRY_MAX_DELAY_SEC := 8.0
## SDK release version.
const VERSION := "1.0.0"
## Alias of `VERSION` for explicit references.
const SDK_VERSION := VERSION
const USER_AGENT := "lpservice-godot/" + VERSION

## Emitted while a file is being downloaded (bytes written so far / expected total).
## `total` is -1 when the server did not provide a Content-Length.
## When several downloads run concurrently the events from each download interleave;
## use the per-file callback / `LpAsset.file_download_progress` to attribute them.
signal download_progress(downloaded: int, total: int)

@export var base_url: String = ""
@export var api_key: String = ""
## Account token from login/register. Usually set via `client.auth`.
var token: String = ""
var timeout_sec: float = DEFAULT_TIMEOUT_SEC
## Maximum number of retries after a retryable failure. 0 disables retries.
var max_retries: int = DEFAULT_MAX_RETRIES
## Base delay of the exponential backoff, in seconds.
var retry_base_delay_sec: float = DEFAULT_RETRY_BASE_DELAY_SEC
## Upper bound for any single retry delay (including `Retry-After`), in seconds.
## A value of 0 means "retry immediately".
var retry_max_delay_sec: float = DEFAULT_RETRY_MAX_DELAY_SEC
## When false (default) only idempotent methods (GET/HEAD/OPTIONS/PUT/DELETE) are
## retried; non-idempotent methods (POST/PATCH) are never retried automatically.
var retry_non_idempotent: bool = false

var auth: LpAuth
var asset: LpAsset
var account: LpAccount
var mail: LpMail
var chart: LpChart

var _request_states: Array[Dictionary] = []
var _last_downloaded_bytes: int = 0


func _init() -> void:
	auth = LpAuth.new(self)
	asset = LpAsset.new(self)
	account = LpAccount.new(self)
	mail = LpMail.new(self)
	chart = LpChart.new(self)


## Sets the service address and optional credentials. Returns self for chaining.
func configure(p_base_url: String, p_api_key: String = "", p_token: String = "") -> LpClient:
	base_url = p_base_url.strip_edges().trim_suffix("/")
	api_key = p_api_key
	token = p_token
	return self


func is_authenticated() -> bool:
	return token != ""


## Sends a JSON request and returns the parsed response body in `LpResult.data`.
## Retryable failures (timeouts/transport errors, HTTP 408/429/5xx except
## `service_maintenance`) are retried with exponential backoff and `Retry-After`
## support, up to `max_retries` times. Pass `cancel_token` to cancel this request.
func request_json(
	method: int,
	path: String,
	query: Dictionary = {},
	body: Variant = null,
	auth_mode: int = AuthMode.NONE,
	timeout_override: float = -1.0,
	cancel_token: Variant = null
) -> LpResult:
	var precheck: LpResult = _precheck_request(auth_mode, cancel_token)
	if precheck != null:
		return precheck
	var has_body := body != null
	var headers := build_headers(auth_mode, has_body)
	var request_body := PackedByteArray()
	if has_body:
		request_body = JSON.stringify(body).to_utf8_buffer()
	return await _start_request(method, path, query, headers, request_body, timeout_override, cancel_token)


## Sends a raw binary request body (e.g. `.lpz` upload) and returns the parsed
## JSON response in `LpResult.data`. Sets an explicit `Content-Length` header
## (required by the server for raw uploads; missing -> HTTP 411).
func request_raw(
	method: int,
	path: String,
	query: Dictionary = {},
	content_type: String = "application/octet-stream",
	body: PackedByteArray = PackedByteArray(),
	auth_mode: int = AuthMode.NONE,
	extra_headers: PackedStringArray = PackedStringArray(),
	timeout_override: float = -1.0,
	cancel_token: Variant = null
) -> LpResult:
	var precheck: LpResult = _precheck_request(auth_mode, cancel_token)
	if precheck != null:
		return precheck
	var resolved_type := content_type if content_type != "" else "application/octet-stream"
	var headers := build_raw_headers(auth_mode, resolved_type, body.size(), extra_headers)
	return await _start_request(method, path, query, headers, body, timeout_override, cancel_token)


func _precheck_request(auth_mode: int, cancel_token: Variant) -> LpResult:
	if not is_inside_tree():
		return LpResult.failure(LpError.transport(
			LpError.NOT_CONFIGURED,
			"LpClient must be added to the scene tree before sending requests"
		))
	if base_url == "":
		return LpResult.failure(LpError.transport(LpError.NOT_CONFIGURED, "base_url is not configured"))
	var credential_error := _check_credentials(auth_mode)
	if credential_error != null:
		return LpResult.failure(credential_error)
	if _is_token_cancelled(cancel_token):
		return _cancelled_result("request cancelled")
	return null


func _start_request(
	method: int,
	path: String,
	query: Dictionary,
	headers: PackedStringArray,
	request_body: PackedByteArray,
	timeout_override: float,
	cancel_token: Variant
) -> LpResult:
	var url := build_url(path, query)
	var timeout := timeout_sec if timeout_override < 0.0 else timeout_override
	var state := {"cancelled": false, "token": cancel_token, "http": null}
	_request_states.append(state)
	var result: LpResult = await _request_bytes_with_retries(
		url, method, headers, request_body, timeout, state
	)
	_request_states.erase(state)
	return result


## Downloads a file (no lpservice credentials are sent; download URLs are pre-signed).
## The file is written directly to disk by HTTPRequest. Pass timeout_override = 0.0 for no timeout.
## Emits `download_progress` while downloading and updates `get_downloaded_bytes()`.
## Pass `cancel_token` to cancel this download; `progress_callback` receives (downloaded, total).
func download_file(
	url: String,
	dest_path: String,
	timeout_override: float = 0.0,
	cancel_token: Variant = null,
	progress_callback: Callable = Callable()
) -> LpResult:
	if not is_inside_tree():
		return LpResult.failure(LpError.transport(
			LpError.NOT_CONFIGURED,
			"LpClient must be added to the scene tree before downloading files"
		))
	if url == "":
		return LpResult.failure(LpError.transport(LpError.NOT_CONFIGURED, "download url is empty"))
	if _is_token_cancelled(cancel_token):
		return _cancelled_result("download cancelled")

	var dir := dest_path.get_base_dir()
	if dir != "" and not DirAccess.dir_exists_absolute(dir):
		var mkdir_err := DirAccess.make_dir_recursive_absolute(dir)
		if mkdir_err != OK:
			return LpResult.failure(LpError.new(
				LpError.FILE_IO_ERROR,
				"failed to create directory %s: %s" % [dir, error_string(mkdir_err)]
			))

	var state := {
		"cancelled": false,
		"token": cancel_token,
		"http": null,
		"progress_downloaded": -1,
		"progress_total": -2,
	}
	_request_states.append(state)
	var retries_allowed := maxi(0, max_retries)
	var attempt := 0
	var result: LpResult = null
	while true:
		var attempt_result: LpResult = await _download_once(
			url, dest_path, timeout_override, state, progress_callback
		)
		if attempt_result.ok:
			result = attempt_result
			break
		var error: LpError = attempt_result.error
		if (
			error == null
			or error.code == LpError.CANCELLED
			or attempt >= retries_allowed
			or not _is_retryable_error(error)
		):
			result = attempt_result
			break
		var delay := _retry_delay_sec(error, attempt)
		attempt += 1
		var slept := await _sleep_cancellable(delay, state)
		if not slept:
			result = _cancelled_result("download cancelled")
			break
		# The previous attempt may have left a partial or error body on disk.
		_remove_file_if_exists(dest_path)
	_request_states.erase(state)
	return result


## Returns how many bytes were downloaded by the current/last download.
func get_downloaded_bytes() -> int:
	return _last_downloaded_bytes


## Returns the number of logical requests (including retry backoff waits) in flight.
func get_active_request_count() -> int:
	return _request_states.size()


## Cancels every in-flight request/download and any pending retry backoff wait.
## Cancelled calls return an `LpError` with code `LpError.CANCELLED` and are not retried.
## Returns the number of pending requests that were marked cancelled.
func cancel_all_requests() -> int:
	var count := 0
	for state in _request_states:
		if bool(state.get("cancelled", false)):
			continue
		state["cancelled"] = true
		var http: Variant = state.get("http", null)
		if http != null and is_instance_valid(http):
			var http_request := http as HTTPRequest
			if http_request != null and not http_request.is_queued_for_deletion():
				http_request.cancel_request()
		count += 1
	return count


func build_url(path: String, query: Dictionary = {}) -> String:
	var url := base_url + path
	if query.is_empty():
		return url
	var parts: Array[String] = []
	for key in query.keys():
		var encoded_key := str(key).uri_encode()
		var encoded_value := str(query[key]).uri_encode()
		parts.append("%s=%s" % [encoded_key, encoded_value])
	return url + "?" + "&".join(parts)


func build_headers(auth_mode: int, has_json_body: bool) -> PackedStringArray:
	var headers := PackedStringArray([
		"Accept: application/json",
		"User-Agent: %s" % USER_AGENT,
	])
	if has_json_body:
		headers.append("Content-Type: application/json")
	return _append_auth_headers(headers, auth_mode)


func build_raw_headers(
	auth_mode: int,
	content_type: String,
	content_length: int,
	extra_headers: PackedStringArray = PackedStringArray()
) -> PackedStringArray:
	var headers := PackedStringArray([
		"Accept: application/json",
		"User-Agent: %s" % USER_AGENT,
		"Content-Type: %s" % content_type,
		"Content-Length: %d" % content_length,
	])
	headers = _append_auth_headers(headers, auth_mode)
	for header in extra_headers:
		headers.append(header)
	return headers


func _append_auth_headers(headers: PackedStringArray, auth_mode: int) -> PackedStringArray:
	if auth_mode == AuthMode.API_KEY or auth_mode == AuthMode.BOTH:
		headers.append("X-API-Key: %s" % api_key)
	if auth_mode == AuthMode.TOKEN or auth_mode == AuthMode.BOTH:
		headers.append("Authorization: Bearer %s" % token)
	return headers


func _check_credentials(auth_mode: int) -> LpError:
	if (auth_mode == AuthMode.API_KEY or auth_mode == AuthMode.BOTH) and api_key == "":
		return LpError.new(LpError.UNAUTHORIZED, "api_key is not configured", 401)
	if (auth_mode == AuthMode.TOKEN or auth_mode == AuthMode.BOTH) and token == "":
		return LpError.new(LpError.UNAUTHORIZED, "account token is empty; login first", 401)
	return null


func _request_bytes_with_retries(
	url: String,
	method: int,
	headers: PackedStringArray,
	request_body: PackedByteArray,
	timeout: float,
	state: Dictionary
) -> LpResult:
	var retries_allowed := 0
	if _is_idempotent_method(method) or retry_non_idempotent:
		retries_allowed = maxi(0, max_retries)
	var attempt := 0
	while true:
		if _is_state_cancelled(state):
			return _cancelled_result("request cancelled")
		var result: LpResult = await _request_bytes_once(
			url, method, headers, request_body, timeout, state
		)
		if result.ok:
			return result
		var error: LpError = result.error
		if error == null or error.code == LpError.CANCELLED:
			return result
		if attempt >= retries_allowed or not _is_retryable_error(error):
			return result
		var delay := _retry_delay_sec(error, attempt)
		attempt += 1
		var slept := await _sleep_cancellable(delay, state)
		if not slept:
			return _cancelled_result("request cancelled")
	return _cancelled_result("request cancelled")


func _request_bytes_once(
	url: String,
	method: int,
	headers: PackedStringArray,
	request_body: PackedByteArray,
	timeout: float,
	state: Dictionary
) -> LpResult:
	if _is_state_cancelled(state):
		return _cancelled_result("request cancelled")
	var http := HTTPRequest.new()
	http.timeout = timeout
	# Polled on the main loop so cancel_request() returns promptly (threaded HTTPRequest
	# can block inside cancel_request() while the worker thread is waiting on the socket).
	http.use_threads = false
	http.max_redirects = 5
	add_child(http)
	var attempt := {
		"done": false,
		"result_code": 0,
		"status": 0,
		"headers": PackedStringArray(),
		"body": PackedByteArray(),
	}
	http.request_completed.connect(_on_http_request_completed.bind(attempt))
	state["http"] = http

	var start_err := http.request_raw(url, headers, method, request_body)
	if start_err != OK:
		state["http"] = null
		http.queue_free()
		return LpResult.failure(LpError.transport(
			LpError.NETWORK_ERROR,
			"failed to start HTTP request: %s" % error_string(start_err)
		))

	var completed_ok: bool = await _wait_for_http_completion(http, attempt, state)
	state["http"] = null
	http.queue_free()
	if not completed_ok:
		return _cancelled_result("request cancelled")

	var result_code: int = int(attempt["result_code"])
	var status: int = int(attempt["status"])
	var response_headers: PackedStringArray = attempt["headers"]
	var response_body: PackedByteArray = attempt["body"]
	if result_code != HTTPRequest.RESULT_SUCCESS:
		return LpResult.failure(_result_code_to_error(result_code))

	var text := response_body.get_string_from_utf8()
	var parsed: Variant = null
	if text != "":
		var json := JSON.new()
		var parse_err := json.parse(text)
		if parse_err != OK:
			if status >= 400:
				return LpResult.failure(_with_retry_after(LpError.from_response(status, null), response_headers))
			return LpResult.failure(LpError.new(
				LpError.INVALID_RESPONSE,
				"response is not valid JSON (HTTP %d)" % status,
				status
			))
		parsed = json.data

	if status < 200 or status >= 300:
		return LpResult.failure(_with_retry_after(LpError.from_response(status, parsed), response_headers))
	return LpResult.success(parsed)


func _download_once(
	url: String,
	dest_path: String,
	timeout_override: float,
	state: Dictionary,
	progress_callback: Callable
) -> LpResult:
	if _is_state_cancelled(state):
		return _cancelled_result("download cancelled")
	var http := HTTPRequest.new()
	http.timeout = timeout_override
	http.use_threads = false
	http.max_redirects = 5
	http.download_file = dest_path
	add_child(http)
	var attempt := {
		"done": false,
		"result_code": 0,
		"status": 0,
		"headers": PackedStringArray(),
		"body": PackedByteArray(),
	}
	http.request_completed.connect(_on_http_request_completed.bind(attempt))
	state["http"] = http
	state["progress_downloaded"] = -1
	state["progress_total"] = -2
	_last_downloaded_bytes = 0

	var headers := PackedStringArray(["User-Agent: %s" % USER_AGENT])
	var start_err := http.request(url, headers, HTTPClient.METHOD_GET)
	if start_err != OK:
		state["http"] = null
		http.queue_free()
		return LpResult.failure(LpError.transport(
			LpError.NETWORK_ERROR,
			"failed to start download: %s" % error_string(start_err)
		))

	while not bool(attempt["done"]):
		if _is_state_cancelled(state):
			state["http"] = null
			if is_instance_valid(http) and not http.is_queued_for_deletion():
				http.cancel_request()
			http.queue_free()
			return _cancelled_result("download cancelled")
		if not is_inside_tree():
			state["http"] = null
			if is_instance_valid(http) and not http.is_queued_for_deletion():
				http.cancel_request()
			http.queue_free()
			return LpResult.failure(LpError.transport(
				LpError.CANCELLED,
				"download cancelled: client left the scene tree"
			))
		await get_tree().process_frame
		if bool(attempt["done"]):
			break
		if is_instance_valid(http):
			var total := http.get_body_size()
			var downloaded := http.get_downloaded_bytes()
			if downloaded <= 0 and total > 0:
				var on_disk := _file_size(dest_path)
				if on_disk > downloaded:
					downloaded = mini(on_disk, total)
			_emit_download_progress(state, maxi(downloaded, 0), total, progress_callback)

	state["http"] = null
	var final_total := 0
	var final_downloaded := 0
	if is_instance_valid(http):
		final_total = http.get_body_size()
		final_downloaded = http.get_downloaded_bytes()
	var on_disk_size := _file_size(dest_path)
	if on_disk_size > final_downloaded:
		final_downloaded = on_disk_size
	if _is_state_cancelled(state):
		http.queue_free()
		return _cancelled_result("download cancelled")
	http.queue_free()

	var result_code: int = int(attempt["result_code"])
	var status: int = int(attempt["status"])
	var response_headers: PackedStringArray = attempt["headers"]
	var response_body: PackedByteArray = attempt["body"]
	if result_code != HTTPRequest.RESULT_SUCCESS:
		return LpResult.failure(_result_code_to_error(result_code))
	if status < 200 or status >= 300:
		var parsed: Variant = null
		if response_body.size() > 0:
			parsed = JSON.parse_string(response_body.get_string_from_utf8())
		return LpResult.failure(_with_retry_after(LpError.from_response(status, parsed), response_headers))

	if final_total <= 0:
		final_total = final_downloaded
	_emit_download_progress(state, final_downloaded, final_total, progress_callback)
	return LpResult.success({"status": status})


func _emit_download_progress(
	state: Dictionary,
	downloaded: int,
	total: int,
	progress_callback: Callable
) -> void:
	_last_downloaded_bytes = downloaded
	var last_downloaded := int(state.get("progress_downloaded", -1))
	var last_total := int(state.get("progress_total", -2))
	if downloaded == last_downloaded and total == last_total:
		return
	state["progress_downloaded"] = downloaded
	state["progress_total"] = total
	if progress_callback.is_valid():
		progress_callback.call(downloaded, total)
	download_progress.emit(downloaded, total)


func _on_http_request_completed(
	result: int,
	response_code: int,
	headers: PackedStringArray,
	body: PackedByteArray,
	attempt: Dictionary
) -> void:
	attempt["result_code"] = result
	attempt["status"] = response_code
	attempt["headers"] = headers
	attempt["body"] = body
	attempt["done"] = true


func _wait_for_http_completion(http: HTTPRequest, attempt: Dictionary, state: Dictionary) -> bool:
	while not bool(attempt["done"]):
		if _is_state_cancelled(state):
			if is_instance_valid(http) and not http.is_queued_for_deletion():
				http.cancel_request()
			return false
		if not is_inside_tree():
			if is_instance_valid(http) and not http.is_queued_for_deletion():
				http.cancel_request()
			return false
		await get_tree().process_frame
	return not _is_state_cancelled(state)


func _sleep_cancellable(delay_sec: float, state: Dictionary) -> bool:
	if delay_sec <= 0.0:
		return not _is_state_cancelled(state)
	var deadline := Time.get_ticks_usec() + int(delay_sec * 1000000.0)
	while Time.get_ticks_usec() < deadline:
		if _is_state_cancelled(state):
			return false
		if not is_inside_tree():
			OS.delay_msec(maxi(1, int(ceil(float(deadline - Time.get_ticks_usec()) / 1000.0))))
			break
		await get_tree().process_frame
	return not _is_state_cancelled(state)


func _is_state_cancelled(state: Dictionary) -> bool:
	if bool(state.get("cancelled", false)):
		return true
	return _is_token_cancelled(state.get("token", null))


func _is_token_cancelled(token: Variant) -> bool:
	if token == null:
		return false
	if token.has_method("is_cancelled"):
		return bool(token.is_cancelled())
	return false


func _cancelled_result(message: String) -> LpResult:
	return LpResult.failure(LpError.transport(LpError.CANCELLED, message))


func _is_idempotent_method(method: int) -> bool:
	return (
		method == HTTPClient.METHOD_GET
		or method == HTTPClient.METHOD_HEAD
		or method == HTTPClient.METHOD_OPTIONS
		or method == HTTPClient.METHOD_PUT
		or method == HTTPClient.METHOD_DELETE
	)


## Whether an error is transient and safe to retry.
## `service_maintenance` (HTTP 503) is a structured business signal and is never retried.
func _is_retryable_error(error: LpError) -> bool:
	if error == null:
		return false
	if error.code == LpError.CANCELLED:
		return false
	if error.code == LpError.SERVICE_MAINTENANCE:
		return false
	if error.code == LpError.TIMEOUT or error.code == LpError.NETWORK_ERROR:
		return true
	if error.status == 408 or error.status == 429:
		return true
	if error.status >= 500 and error.status <= 599:
		return true
	return false


func _retry_delay_sec(error: LpError, retry_index: int) -> float:
	var base := maxf(0.0, retry_base_delay_sec)
	var max_delay := maxf(0.0, retry_max_delay_sec)
	var delay := base * pow(2.0, retry_index)
	var retry_after := _retry_after_seconds(error)
	if retry_after >= 0.0:
		delay = maxf(delay, retry_after)
	return clampf(delay, 0.0, max_delay)


func _retry_after_seconds(error: LpError) -> float:
	if error == null or error.details.is_empty():
		return -1.0
	if not error.details.has("retryAfterSeconds"):
		return -1.0
	return _parse_seconds(error.details["retryAfterSeconds"])


func _parse_seconds(value: Variant) -> float:
	if typeof(value) == TYPE_INT or typeof(value) == TYPE_FLOAT:
		var number := float(value)
		return number if number >= 0.0 else -1.0
	if typeof(value) == TYPE_STRING:
		var text := str(value).strip_edges()
		if text.is_valid_float():
			var parsed := text.to_float()
			return parsed if parsed >= 0.0 else -1.0
	return -1.0


func _with_retry_after(error: LpError, response_headers: PackedStringArray) -> LpError:
	var header_value := _find_header(response_headers, "retry-after")
	if header_value != "":
		var seconds := _parse_seconds(header_value)
		if seconds >= 0.0:
			error.details["retryAfterSeconds"] = seconds
	return error


func _find_header(headers: PackedStringArray, name_lower: String) -> String:
	var prefix := name_lower + ":"
	for line in headers:
		var lower := line.to_lower()
		if lower.begins_with(prefix):
			return line.substr(prefix.length()).strip_edges()
	return ""


func _file_size(path: String) -> int:
	if not FileAccess.file_exists(path):
		return 0
	var file := FileAccess.open(path, FileAccess.READ)
	if file == null:
		return 0
	var length := file.get_length()
	file.close()
	return length


func _remove_file_if_exists(path: String) -> void:
	if FileAccess.file_exists(path):
		DirAccess.remove_absolute(path)


func _result_code_to_error(result_code: int) -> LpError:
	match result_code:
		HTTPRequest.RESULT_TIMEOUT:
			return LpError.transport(LpError.TIMEOUT, "request timed out")
		HTTPRequest.RESULT_CANT_CONNECT:
			return LpError.transport(LpError.NETWORK_ERROR, "cannot connect to server")
		HTTPRequest.RESULT_CANT_RESOLVE:
			return LpError.transport(LpError.NETWORK_ERROR, "cannot resolve host")
		HTTPRequest.RESULT_CONNECTION_ERROR:
			return LpError.transport(LpError.NETWORK_ERROR, "connection error")
		HTTPRequest.RESULT_TLS_HANDSHAKE_ERROR:
			return LpError.transport(LpError.NETWORK_ERROR, "TLS handshake failed")
		HTTPRequest.RESULT_NO_RESPONSE:
			return LpError.transport(LpError.NETWORK_ERROR, "server closed connection without response")
		HTTPRequest.RESULT_DOWNLOAD_FILE_CANT_OPEN:
			return LpError.transport(LpError.FILE_IO_ERROR, "cannot open download file for writing")
		HTTPRequest.RESULT_DOWNLOAD_FILE_WRITE_ERROR:
			return LpError.transport(LpError.FILE_IO_ERROR, "failed to write download file")
		HTTPRequest.RESULT_BODY_SIZE_LIMIT_EXCEEDED:
			return LpError.transport(LpError.INVALID_RESPONSE, "response body size limit exceeded")
		_:
			return LpError.transport(
				LpError.NETWORK_ERROR,
				"HTTP request failed (code %d)" % result_code
			)
