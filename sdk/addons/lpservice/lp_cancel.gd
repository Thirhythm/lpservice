class_name LpCancelToken
extends RefCounted

## Lightweight cancellation token shared by callers of `LpClient` and `LpAsset`.
## Pass it as the optional `cancel_token` argument of `request_json` /
## `download_file`, then call `cancel()` to abort the pending operation.
## Cancelled operations return an `LpResult` whose error code is `LpError.CANCELLED`.

var _cancelled := false


func cancel() -> void:
	_cancelled = true


func is_cancelled() -> bool:
	return _cancelled


func reset() -> void:
	_cancelled = false
