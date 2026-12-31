extends Node

## Minimal login + resource sync example.
## Attach this script to a Node, set base_url / api_key in the inspector or here.

@export var base_url := "https://lpservice.thirhythm.top"
@export var api_key := ""
@export var module_name := "sympathy"
@export var install_dir := "user://song_packages/sympathy"
@export var account_email := "alice@example.com"
@export var account_password := "password123"
## Optional app secret mixed into the session encryption key (empty = device-bound only).
@export var session_encryption_key := ""

var client: LpClient


func _ready() -> void:
	client = LpClient.new()
	client.configure(base_url, api_key)
	# Sessions are stored encrypted at rest (user://lpservice/session.json).
	# Legacy plaintext session files are migrated transparently on restore.
	if session_encryption_key != "":
		client.auth.session_store.set_encryption_key(session_encryption_key)
	add_child(client)
	client.auth.restore_session()
	client.asset.sync_progress.connect(_on_sync_progress)
	_run.call_deferred()


func _run() -> void:
	var me: LpResult = await client.auth.me()
	if not me.ok:
		if me.error.is_maintenance():
			push_warning("服务维护中，稍后再试")
			return
		if not me.error.is_unauthorized():
			push_error("获取账户信息失败: %s" % me.error)
			return
		var login: LpResult = await client.auth.login(account_email, account_password)
		if not login.ok:
			_handle_error("登录失败", login.error)
			return

	var sync: LpResult = await client.asset.sync(module_name, install_dir)
	if not sync.ok:
		_handle_error("资源更新失败", sync.error)
		return
	print("更新完成: 新下载 %d 个, 未变化 %d 个, 共 %d 个" % [
		sync.data["updated"].size(),
		int(sync.data["unchanged"]),
		int(sync.data["total"]),
	])

	# 其余模块（均为 await + LpResult）：client.account / client.mail / client.chart
	# 例如：
	#   var cfg: LpResult = await client.account.get_config()
	#   var mails: LpResult = await client.mail.list()
	#   var upload: LpResult = await client.chart.upload("user://song.lpz")


func _handle_error(prefix: String, error: LpError) -> void:
	match error.code:
		LpError.INVALID_CREDENTIALS:
			push_error("%s: 邮箱或密码错误" % prefix)
		LpError.ACCOUNT_BANNED:
			push_error("%s: 账户已被封禁 (bannedUntil=%s)" % [prefix, str(error.details.get("bannedUntil"))])
		LpError.SERVICE_MAINTENANCE:
			push_warning("%s: 服务维护中" % prefix)
		LpError.CHECKSUM_MISMATCH:
			push_error("%s: 文件校验失败 %s" % [prefix, str(error.details.get("file", ""))])
		_:
			push_error("%s: %s" % [prefix, error])


func _on_sync_progress(module: String, completed: int, total: int, file_name: String) -> void:
	if file_name != "":
		print("[%s] %d/%d %s" % [module, completed, total, file_name])
