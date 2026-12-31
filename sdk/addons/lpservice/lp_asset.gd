class_name LpAsset
extends RefCounted

signal sync_progress(module: String, completed: int, total: int, file_name: String)
signal file_updated(module: String, file_name: String, path: String)
## Emitted while an individual file is being downloaded during `sync()`.
## `total` is -1 when the server did not provide a Content-Length.
signal file_download_progress(module: String, file_name: String, downloaded: int, total: int)

const DEFAULT_MANIFEST_DIR := "user://lpservice/manifests"
const HASH_CHUNK_BYTES := 262144
const PART_SUFFIX := ".part"
const DEFAULT_MAX_CONCURRENT_DOWNLOADS := 3

## Owning client. Kept untyped to avoid a cyclic class reference with LpClient.
var client
var manifest_dir: String = DEFAULT_MANIFEST_DIR
## Maximum number of files downloaded in parallel by `sync()`.
var max_concurrent_downloads: int = DEFAULT_MAX_CONCURRENT_DOWNLOADS

var _active_sync_token: LpCancelToken = null


func _init(p_client) -> void:
	client = p_client


func is_syncing() -> bool:
	return _active_sync_token != null


## Requests cancellation of the in-flight `sync()`. The sync returns an
## `LpError` with code `LpError.CANCELLED` and removes `.part` files.
func cancel_sync() -> void:
	if _active_sync_token != null:
		_active_sync_token.cancel()


## Fetches and merges `/api/sha256` and `/api/download` into one manifest:
## `{ "module": String, "files": [{ "name", "path", "size", "modified", "sha256", "url" }] }`.
func fetch_manifest(module: String, cancel_token: Variant = null) -> LpResult:
	var query := {"module": module}
	var hashes: LpResult = await client.request_json(
		HTTPClient.METHOD_GET,
		"/api/sha256",
		query,
		null,
		LpClient.AuthMode.API_KEY,
		-1.0,
		cancel_token
	)
	if not hashes.ok:
		return hashes
	var urls: LpResult = await client.request_json(
		HTTPClient.METHOD_GET,
		"/api/download",
		query,
		null,
		LpClient.AuthMode.API_KEY,
		-1.0,
		cancel_token
	)
	if not urls.ok:
		return urls
	return _merge_manifest(module, hashes.data, urls.data)


## Downloads every file that is missing or differs from the remote manifest into
## `install_dir`, verifying SHA256 before replacing existing files.
## Returns `{ "module", "installDir", "updated", "unchanged", "total", "obsolete" }`.
## Obsolete local files (removed from the module remotely) are reported, never deleted.
## Changed files are downloaded concurrently, bounded by `max_concurrent_downloads`.
## When `verify_local` is true, existing local files are re-hashed with SHA256 instead
## of trusting the local manifest hash/size (detects same-size tampering).
func sync(module: String, install_dir: String, verify_local: bool = false) -> LpResult:
	var token := LpCancelToken.new()
	_active_sync_token = token
	var result: LpResult = await _sync_internal(module, install_dir, verify_local, token)
	if _active_sync_token == token:
		_active_sync_token = null
	return result


func _sync_internal(
	module: String,
	install_dir: String,
	verify_local: bool,
	token: LpCancelToken
) -> LpResult:
	if install_dir == "":
		return LpResult.failure(LpError.new(LpError.FILE_IO_ERROR, "install_dir is empty"))
	if not DirAccess.dir_exists_absolute(install_dir):
		var mkdir_err := DirAccess.make_dir_recursive_absolute(install_dir)
		if mkdir_err != OK:
			return LpResult.failure(LpError.new(
				LpError.FILE_IO_ERROR,
				"failed to create install directory %s: %s" % [install_dir, error_string(mkdir_err)]
			))

	var remote_result: LpResult = await fetch_manifest(module, token)
	if not remote_result.ok:
		return remote_result
	if typeof(remote_result.data) != TYPE_DICTIONARY:
		return LpResult.failure(LpError.new(LpError.INVALID_RESPONSE, "manifest response is not a JSON object"))
	var remote_files: Array = remote_result.data.get("files", [])
	var local_manifest := _load_local_manifest(module)
	var local_files: Dictionary = local_manifest.get("files", {})

	var jobs: Array = []
	for item in remote_files:
		if typeof(item) != TYPE_DICTIONARY:
			return LpResult.failure(LpError.new(LpError.INVALID_RESPONSE, "manifest entry is not an object"))
		var file_name := str(item.get("name", ""))
		if not _is_valid_file_name(file_name):
			return LpResult.failure(LpError.new(
				LpError.INVALID_RESPONSE,
				"invalid file name in manifest: %s" % file_name
			))
		var sha := str(item.get("sha256", "")).to_lower()
		if sha == "":
			return LpResult.failure(LpError.new(
				LpError.INVALID_RESPONSE,
				"manifest entry has empty sha256: %s" % file_name
			))
		var size := int(item.get("size", 0))
		jobs.append({
			"item": item,
			"name": file_name,
			"sha256": sha,
			"size": size,
			"dest_path": install_dir.path_join(file_name),
		})

	var total := jobs.size()
	var completed := 0
	sync_progress.emit(module, completed, total, "")

	var state := {
		"next": 0,
		"total": total,
		"completed": 0,
		"unchanged": 0,
		"updated": [],
		"workers_left": 0,
		"stop": false,
		"error": null,
		"cancelled": false,
	}

	var worker_count := mini(maxi(1, max_concurrent_downloads), jobs.size())
	state["workers_left"] = worker_count
	for i in range(worker_count):
		_sync_worker(module, jobs, local_files, verify_local, token, state)

	while int(state["workers_left"]) > 0:
		if client == null or not client.is_inside_tree():
			token.cancel()
			state["stop"] = true
			break
		await client.get_tree().process_frame

	var error_result: Variant = state["error"]
	if error_result != null:
		return error_result as LpResult
	if bool(state["cancelled"]) or token.is_cancelled():
		return LpResult.failure(LpError.transport(LpError.CANCELLED, "sync cancelled"))

	var updated: Array[String] = []
	for name in state["updated"]:
		updated.append(str(name))
	updated.sort()
	return LpResult.success({
		"module": module,
		"installDir": install_dir,
		"updated": updated,
		"unchanged": int(state["unchanged"]),
		"total": total,
		"obsolete": _compute_obsolete(local_files, remote_files),
	})


func _sync_worker(
	module: String,
	jobs: Array,
	local_files: Dictionary,
	verify_local: bool,
	token: LpCancelToken,
	state: Dictionary
) -> void:
	while true:
		if bool(state["stop"]):
			break
		if token.is_cancelled():
			state["cancelled"] = true
			state["stop"] = true
			break
		var index := int(state["next"])
		if index >= jobs.size():
			break
		state["next"] = index + 1
		var job: Dictionary = jobs[index]
		var file_name := str(job["name"])
		var sha := str(job["sha256"])
		var size := int(job["size"])
		var dest_path := str(job["dest_path"])
		var local_entry: Variant = local_files.get(file_name, {})
		var entry_dict: Dictionary = local_entry if typeof(local_entry) == TYPE_DICTIONARY else {}

		var matches: bool = await _local_matches(dest_path, entry_dict, size, sha, verify_local)
		if token.is_cancelled():
			state["cancelled"] = true
			state["stop"] = true
			break
		if matches:
			state["unchanged"] = int(state["unchanged"]) + 1
		else:
			var download_result: LpResult = await _download_verified(
				module, job["item"], dest_path, file_name, sha, token
			)
			if not download_result.ok:
				if download_result.error != null and download_result.error.code == LpError.CANCELLED:
					state["cancelled"] = true
				else:
					state["error"] = download_result
				state["stop"] = true
				token.cancel()
				break
			local_files[file_name] = {
				"size": size,
				"sha256": sha,
				"modified": str(job["item"].get("modified", "")),
			}
			var save_result: LpResult = _save_local_manifest(module, local_files)
			if not save_result.ok:
				state["error"] = save_result
				state["stop"] = true
				token.cancel()
				break
			var updated_list: Array = state["updated"]
			updated_list.append(file_name)
			file_updated.emit(module, file_name, dest_path)

		state["completed"] = int(state["completed"]) + 1
		sync_progress.emit(module, int(state["completed"]), int(state["total"]), file_name)
	state["workers_left"] = int(state["workers_left"]) - 1


## Computes a file's SHA256 hex digest. Uses a worker thread and polls a frame
## while hashing when the client is in the scene tree; otherwise hashes synchronously.
func sha256_file(path: String) -> String:
	if client != null and client.is_inside_tree():
		var thread := Thread.new()
		var state := {"hash": ""}
		var start_err := thread.start(_thread_hash.bind(path, state))
		if start_err == OK:
			while thread.is_alive():
				await client.get_tree().process_frame
			thread.wait_to_finish()
			return str(state["hash"])
	return _hash_file_sync(path)


static func _hash_file_sync(path: String) -> String:
	var file := FileAccess.open(path, FileAccess.READ)
	if file == null:
		return ""
	var ctx := HashingContext.new()
	if ctx.start(HashingContext.HASH_SHA256) != OK:
		file.close()
		return ""
	while true:
		var chunk := file.get_buffer(HASH_CHUNK_BYTES)
		if chunk.size() > 0:
			ctx.update(chunk)
		if chunk.size() < HASH_CHUNK_BYTES:
			break
	file.close()
	return ctx.finish().hex_encode()


static func _thread_hash(path: String, state: Dictionary) -> void:
	state["hash"] = _hash_file_sync(path)


func _download_verified(
	module: String,
	item: Dictionary,
	dest_path: String,
	file_name: String,
	expected_sha: String,
	cancel_token: Variant = null
) -> LpResult:
	if _is_token_cancelled(cancel_token):
		return LpResult.failure(LpError.transport(LpError.CANCELLED, "sync cancelled"))
	var url := str(item.get("url", ""))
	if url == "":
		return LpResult.failure(LpError.new(
			LpError.INVALID_RESPONSE,
			"manifest entry has empty download url: %s" % file_name
		))
	var part_path := dest_path + PART_SUFFIX
	_remove_file_if_exists(part_path)

	var progress_callback := func(downloaded: int, total: int) -> void:
		file_download_progress.emit(module, file_name, downloaded, total)
	var download_result: LpResult = await client.download_file(
		url, part_path, 0.0, cancel_token, progress_callback
	)
	if _is_token_cancelled(cancel_token):
		_remove_file_if_exists(part_path)
		return LpResult.failure(LpError.transport(LpError.CANCELLED, "sync cancelled"))
	if not download_result.ok:
		_remove_file_if_exists(part_path)
		return download_result

	var actual_sha: String = await sha256_file(part_path)
	if _is_token_cancelled(cancel_token):
		_remove_file_if_exists(part_path)
		return LpResult.failure(LpError.transport(LpError.CANCELLED, "sync cancelled"))
	if actual_sha == "":
		_remove_file_if_exists(part_path)
		return LpResult.failure(LpError.new(
			LpError.FILE_IO_ERROR,
			"failed to hash downloaded file: %s" % file_name
		))
	actual_sha = actual_sha.to_lower()
	if actual_sha != expected_sha:
		_remove_file_if_exists(part_path)
		return LpResult.failure(LpError.new(
			LpError.CHECKSUM_MISMATCH,
			"SHA256 mismatch for %s" % file_name,
			0,
			{"file": file_name, "expected": expected_sha, "actual": actual_sha}
		))

	var move_err := _replace_file(part_path, dest_path)
	if move_err != OK:
		_remove_file_if_exists(part_path)
		return LpResult.failure(LpError.new(
			LpError.FILE_IO_ERROR,
			"failed to move %s into place: %s" % [file_name, error_string(move_err)]
		))
	return LpResult.success(null)


func _merge_manifest(module: String, hash_body: Variant, url_body: Variant) -> LpResult:
	var urls := {}
	if typeof(url_body) == TYPE_DICTIONARY:
		for item in url_body.get("files", []):
			if typeof(item) == TYPE_DICTIONARY and item.has("name"):
				urls[str(item["name"])] = str(item.get("url", ""))
	var merged: Array = []
	if typeof(hash_body) == TYPE_DICTIONARY:
		for item in hash_body.get("files", []):
			if typeof(item) != TYPE_DICTIONARY or not item.has("name"):
				continue
			var file_name := str(item["name"])
			var url := str(urls.get(file_name, ""))
			if url == "":
				continue
			merged.append({
				"name": file_name,
				"path": str(item.get("path", "")),
				"size": int(item.get("size", 0)),
				"modified": str(item.get("modified", "")),
				"sha256": str(item.get("sha256", "")).to_lower(),
				"url": url,
			})
	return LpResult.success({"module": module, "files": merged})


func _local_matches(
	dest_path: String,
	entry: Dictionary,
	size: int,
	sha: String,
	verify_local: bool = false
) -> bool:
	if entry.is_empty():
		return false
	if str(entry.get("sha256", "")).to_lower() != sha:
		return false
	if int(entry.get("size", -1)) != size:
		return false
	if not FileAccess.file_exists(dest_path):
		return false
	var file := FileAccess.open(dest_path, FileAccess.READ)
	if file == null:
		return false
	var length := file.get_length()
	file.close()
	if length != size:
		return false
	if not verify_local:
		return true
	var actual: String = await sha256_file(dest_path)
	return actual != "" and actual.to_lower() == sha


func _is_token_cancelled(token: Variant) -> bool:
	if token == null:
		return false
	if token.has_method("is_cancelled"):
		return bool(token.is_cancelled())
	return false


func _is_valid_file_name(file_name: String) -> bool:
	if file_name == "" or file_name == "." or file_name == "..":
		return false
	return not file_name.contains("/") and not file_name.contains("\\")


func _compute_obsolete(local_files: Dictionary, remote_files: Array) -> Array[String]:
	var remote_names := {}
	for item in remote_files:
		if typeof(item) == TYPE_DICTIONARY:
			remote_names[str(item.get("name", ""))] = true
	var obsolete: Array[String] = []
	for key in local_files.keys():
		var file_name := str(key)
		if not remote_names.has(file_name):
			obsolete.append(file_name)
	obsolete.sort()
	return obsolete


func _manifest_path(module: String) -> String:
	return manifest_dir.path_join(module.md5_text() + ".json")


func _load_local_manifest(module: String) -> Dictionary:
	var path := _manifest_path(module)
	if not FileAccess.file_exists(path):
		return {"module": module, "files": {}}
	var file := FileAccess.open(path, FileAccess.READ)
	if file == null:
		return {"module": module, "files": {}}
	var text := file.get_as_text()
	file.close()
	var parsed: Variant = JSON.parse_string(text)
	if typeof(parsed) != TYPE_DICTIONARY:
		return {"module": module, "files": {}}
	var files: Variant = parsed.get("files", {})
	if typeof(files) != TYPE_DICTIONARY:
		return {"module": module, "files": {}}
	return {"module": module, "files": files}


func _save_local_manifest(module: String, files: Dictionary) -> LpResult:
	var path := _manifest_path(module)
	var dir := path.get_base_dir()
	if dir != "" and not DirAccess.dir_exists_absolute(dir):
		var mkdir_err := DirAccess.make_dir_recursive_absolute(dir)
		if mkdir_err != OK:
			return LpResult.failure(LpError.new(
				LpError.FILE_IO_ERROR,
				"failed to create manifest directory: %s" % error_string(mkdir_err)
			))
	var tmp_path := path + ".tmp"
	var file := FileAccess.open(tmp_path, FileAccess.WRITE)
	if file == null:
		return LpResult.failure(LpError.new(
			LpError.FILE_IO_ERROR,
			"failed to write local manifest: %s" % error_string(FileAccess.get_open_error())
		))
	file.store_string(JSON.stringify({"module": module, "files": files}, "\t"))
	file.close()
	var rename_err := _replace_file(tmp_path, path)
	if rename_err != OK:
		_remove_file_if_exists(tmp_path)
		return LpResult.failure(LpError.new(
			LpError.FILE_IO_ERROR,
			"failed to save local manifest: %s" % error_string(rename_err)
		))
	return LpResult.success(null)


func _replace_file(from_path: String, to_path: String) -> Error:
	if FileAccess.file_exists(to_path):
		var remove_err := DirAccess.remove_absolute(to_path)
		if remove_err != OK:
			return remove_err
	return DirAccess.rename_absolute(from_path, to_path)


func _remove_file_if_exists(path: String) -> void:
	if FileAccess.file_exists(path):
		DirAccess.remove_absolute(path)
