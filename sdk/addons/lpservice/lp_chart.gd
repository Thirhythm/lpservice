class_name LpChart
extends RefCounted

## Owning client. Kept untyped to avoid a cyclic class reference with LpClient.
var client


func _init(p_client) -> void:
	client = p_client


## Returns `{charts, skipped}` for charts whose `chart.lp` Creator matches the current username.
func list_mine() -> LpResult:
	return await client.request_json(
		HTTPClient.METHOD_GET,
		"/api/charts/mine",
		{},
		null,
		LpClient.AuthMode.TOKEN
	)


## Reads a local `.lpz` file into memory and uploads it as a raw binary stream.
## `file_name` defaults to the file's base name; the server renames on collision.
func upload(file_path: String, file_name: String = "") -> LpResult:
	if file_path == "":
		return LpResult.failure(LpError.new(LpError.FILE_IO_ERROR, "chart file_path is empty"))
	var resolved_name := file_name if file_name != "" else file_path.get_file()
	if not _is_valid_chart_name(resolved_name):
		return LpResult.failure(LpError.new(
			LpError.INVALID_ARGUMENT,
			"chart file name must be a single .lpz file name: %s" % resolved_name
		))
	if not FileAccess.file_exists(file_path):
		return LpResult.failure(LpError.new(
			LpError.FILE_IO_ERROR,
			"chart file does not exist: %s" % file_path
		))
	var file := FileAccess.open(file_path, FileAccess.READ)
	if file == null:
		return LpResult.failure(LpError.new(
			LpError.FILE_IO_ERROR,
			"failed to open chart file %s: %s" % [file_path, error_string(FileAccess.get_open_error())]
		))
	var data := file.get_buffer(file.get_length())
	file.close()
	return await upload_bytes(data, resolved_name)


## Uploads raw `.lpz` bytes with `Content-Type: application/octet-stream` and an
## explicit `Content-Length`. The file is read fully into memory before sending.
func upload_bytes(data: PackedByteArray, file_name: String) -> LpResult:
	if not _is_valid_chart_name(file_name):
		return LpResult.failure(LpError.new(
			LpError.INVALID_ARGUMENT,
			"chart file name must be a single .lpz file name: %s" % file_name
		))
	return await client.request_raw(
		HTTPClient.METHOD_PUT,
		"/api/charts/upload",
		{"name": file_name},
		"application/octet-stream",
		data,
		LpClient.AuthMode.TOKEN
	)


func remove(path: String) -> LpResult:
	return await client.request_json(
		HTTPClient.METHOD_POST,
		"/api/charts/remove",
		{},
		{"path": path},
		LpClient.AuthMode.TOKEN
	)


func _is_valid_chart_name(file_name: String) -> bool:
	if file_name == "" or file_name == "." or file_name == "..":
		return false
	if file_name.contains("/") or file_name.contains("\\"):
		return false
	return file_name.get_extension().to_lower() == "lpz"
