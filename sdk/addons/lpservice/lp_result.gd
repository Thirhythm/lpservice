class_name LpResult
extends RefCounted

var ok: bool
var data: Variant
var error: LpError


func _init(p_ok: bool, p_data: Variant = null, p_error: LpError = null) -> void:
	ok = p_ok
	data = p_data
	error = p_error


static func success(p_data: Variant = null) -> LpResult:
	return LpResult.new(true, p_data, null)


static func failure(p_error: LpError) -> LpResult:
	return LpResult.new(false, null, p_error)


func _to_string() -> String:
	if ok:
		return "LpResult(ok)"
	return "LpResult(%s)" % str(error)
