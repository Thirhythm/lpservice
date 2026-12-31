class_name LpLoginDialog
extends Control

## Emitted after a successful login. `session` is the response body from
## `POST /api/account/login` (contains `token`, `expiresAt` and `user`).
signal login_succeeded(session: Dictionary)
## Emitted when a login attempt fails, carrying the original SDK error.
signal login_failed(error: LpError)
## Emitted when the dialog is hidden by the user or after a successful login.
signal closed

# Material Design 3 light color tokens, aligned with the lpservice web console.
const COLOR_PRIMARY := Color("0061a4")
const COLOR_ON_PRIMARY := Color("ffffff")
const COLOR_SURFACE_CONTAINER_LOWEST := Color("ffffff")
const COLOR_SURFACE_CONTAINER := Color("eceef4")
const COLOR_SURFACE_CONTAINER_HIGH := Color("e6e8ee")
const COLOR_ON_SURFACE := Color("191c20")
const COLOR_ON_SURFACE_VARIANT := Color("43474e")
const COLOR_OUTLINE := Color("73777f")
const COLOR_OUTLINE_VARIANT := Color("c3c7cf")
const COLOR_ERROR := Color("b3261e")
const COLOR_ERROR_CONTAINER := Color("f9dedc")
const COLOR_ON_ERROR_CONTAINER := Color("410e0b")
const COLOR_SCRIM := Color(0.0, 0.0, 0.0, 0.36)

const FONT_NAMES := [
	"Roboto",
	"Noto Sans SC",
	"Noto Sans CJK SC",
	"Source Han Sans SC",
	"PingFang SC",
	"Microsoft YaHei",
	"WenQuanYi Micro Hei",
	"sans-serif",
]

const CARD_MIN_WIDTH := 280.0
const CARD_MAX_WIDTH := 400.0
const CARD_MARGIN := 24.0

## Client used for `auth.login()`. Can also be passed to `open()`.
var client: LpClient
## Overrides the "forgot password" browser URL. Empty uses `<client.base_url>/dashboard`.
var forgot_password_url := ""
## Overrides the "register account" browser URL. Empty uses `<client.base_url>/dashboard`.
var register_url := ""
## Optional replacement for `OS.shell_open`. Receives the URL and may return an `Error` int.
var open_url_handler: Callable

var _built := false
var _busy := false
var _error_message := ""

var _font_regular: SystemFont
var _font_medium: SystemFont
var _font_bold: SystemFont
var _edit_normal: StyleBoxFlat
var _edit_focus: StyleBoxFlat
var _edit_error_normal: StyleBoxFlat
var _edit_error_focus: StyleBoxFlat
var _edit_read_only: StyleBoxFlat

var _card: PanelContainer
var _title_label: Label
var _subtitle_label: Label
var _close_button: Button
var _email_edit: LineEdit
var _password_edit: LineEdit
var _error_panel: PanelContainer
var _error_label: Label
var _login_button: Button
var _forgot_button: Button
var _register_button: Button


func _init() -> void:
	visible = false


func _ready() -> void:
	_ensure_built()
	set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	_update_card_width()


func _input(event: InputEvent) -> void:
	if not visible or _busy:
		return
	if event.is_action_pressed("ui_cancel"):
		if is_inside_tree():
			get_viewport().set_input_as_handled()
		close()


## Shows the dialog as a modal overlay. Pass a client to set or replace `client`.
func open(p_client: LpClient = null) -> void:
	if p_client != null:
		client = p_client
	_ensure_built()
	_set_busy(false)
	_clear_error()
	_password_edit.text = ""
	visible = true
	_update_card_width()
	if is_inside_tree():
		var target: LineEdit = _email_edit if _email_edit.text.strip_edges() == "" else _password_edit
		target.call_deferred("grab_focus")


## Hides the dialog. Ignored while a login request is in flight.
func close() -> void:
	if _busy or not _built or not visible:
		return
	visible = false
	_clear_error()
	closed.emit()


func is_busy() -> bool:
	return _busy


## Returns the currently displayed error message, or an empty string.
func get_error_message() -> String:
	return _error_message


## Clears the error banner and field error highlights.
func clear_error() -> void:
	_clear_error()


## Submits the email/password form. Usually triggered by the login button or Enter.
func submit_login() -> void:
	if not _built or _busy:
		return
	_clear_error()
	var email := _email_edit.text.strip_edges()
	var password := _password_edit.text
	if email == "" or password == "":
		_show_error("请输入邮箱和密码。")
		if email == "":
			_set_field_error(_email_edit, true)
			_focus_control(_email_edit)
		else:
			_set_field_error(_password_edit, true)
			_focus_control(_password_edit)
		return
	if not is_valid_email(email):
		_show_error("请输入有效的邮箱地址。")
		_set_field_error(_email_edit, true)
		_focus_control(_email_edit)
		return
	if client == null:
		_show_error("未配置登录客户端。")
		return
	_set_busy(true)
	var result: LpResult = await client.auth.login(email, password)
	_set_busy(false)
	if not is_inside_tree():
		return
	if result != null and result.ok:
		var session: Dictionary = {}
		if typeof(result.data) == TYPE_DICTIONARY:
			session = result.data
		_password_edit.text = ""
		var was_visible := visible
		visible = false
		_clear_error()
		login_succeeded.emit(session)
		if was_visible:
			closed.emit()
		return
	var error: LpError = null
	if result != null:
		error = result.error
	if error == null:
		error = LpError.transport(LpError.UNKNOWN, "login failed")
	_show_error(describe_login_error(error))
	login_failed.emit(error)


## Opens the forgot-password page in the system browser. Returns an `Error` code.
func open_forgot_password() -> int:
	return _open_external_url(resolve_forgot_password_url())


## Opens the registration page in the system browser. Returns an `Error` code.
func open_register() -> int:
	return _open_external_url(resolve_register_url())


func resolve_forgot_password_url() -> String:
	var custom := forgot_password_url.strip_edges()
	if custom != "":
		return custom
	return _default_portal_url()


func resolve_register_url() -> String:
	var custom := register_url.strip_edges()
	if custom != "":
		return custom
	return _default_portal_url()


## Maps a login `LpError` to a user-facing message.
static func describe_login_error(error: LpError) -> String:
	if error == null:
		return "登录失败，请稍后重试。"
	match error.code:
		LpError.INVALID_CREDENTIALS:
			return "邮箱或密码错误。"
		LpError.ACCOUNT_BANNED:
			var banned_until: Variant = error.details.get("bannedUntil")
			if banned_until != null and str(banned_until) != "":
				return "账户已被封禁，解封时间：%s" % str(banned_until)
			return "账户已被封禁。"
		LpError.SERVICE_MAINTENANCE:
			return "服务维护中，请稍后再试。"
		"invalid_email":
			return "请输入有效的邮箱地址。"
		"invalid_password":
			return "密码不符合要求。"
		"invalid_input":
			return "输入信息不合法，请检查后重试。"
		LpError.TIMEOUT:
			return "请求超时，请稍后重试。"
		LpError.NETWORK_ERROR:
			return "网络连接失败，请检查网络后重试。"
		LpError.NOT_CONFIGURED:
			return "服务尚未配置，无法登录。"
		LpError.CANCELLED:
			return "登录已取消。"
	if error.is_maintenance():
		return "服务维护中，请稍后再试。"
	if error.message.strip_edges() != "":
		return error.message
	return "登录失败，请稍后重试。"


static func is_valid_email(email: String) -> bool:
	var pattern := RegEx.new()
	if pattern.compile("^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$") != OK:
		return false
	return pattern.search(email) != null


func _default_portal_url() -> String:
	if client == null:
		return ""
	var base := client.base_url.strip_edges().trim_suffix("/")
	if base == "":
		return ""
	return base + "/dashboard"


func _open_external_url(url: String) -> int:
	if url == "":
		_show_error("未配置网页地址，无法打开浏览器。")
		return ERR_INVALID_PARAMETER
	var result := OK
	if open_url_handler.is_valid():
		var handler_result: Variant = open_url_handler.call(url)
		if typeof(handler_result) == TYPE_INT:
			result = int(handler_result)
	else:
		result = int(OS.shell_open(url))
	if result != OK:
		_show_error("无法打开浏览器，请手动访问：%s" % url)
		return result
	_clear_error()
	return OK


func _on_forgot_pressed() -> void:
	open_forgot_password()


func _on_register_pressed() -> void:
	open_register()


func _on_email_submitted(_text: String) -> void:
	_focus_control(_password_edit)


func _on_password_submitted(_text: String) -> void:
	submit_login()


func _on_field_changed(_text: String) -> void:
	if _error_message != "":
		_clear_error()


func _focus_control(control: Control) -> void:
	if is_inside_tree():
		control.grab_focus()


func _set_busy(busy: bool) -> void:
	_busy = busy
	if not _built:
		return
	_email_edit.editable = not busy
	_password_edit.editable = not busy
	_login_button.disabled = busy
	_close_button.disabled = busy
	_forgot_button.disabled = busy
	_register_button.disabled = busy
	_login_button.text = "登录中…" if busy else "登录"


func _show_error(message: String) -> void:
	_ensure_built()
	_error_message = message
	_error_label.text = message
	_error_panel.visible = true


func _clear_error() -> void:
	_error_message = ""
	if _error_panel != null:
		_error_panel.visible = false
		_error_label.text = ""
	if _email_edit != null:
		_set_field_error(_email_edit, false)
	if _password_edit != null:
		_set_field_error(_password_edit, false)


func _set_field_error(edit: LineEdit, has_error: bool) -> void:
	edit.add_theme_stylebox_override("normal", _edit_error_normal if has_error else _edit_normal)
	edit.add_theme_stylebox_override("focus", _edit_error_focus if has_error else _edit_focus)


func _update_card_width() -> void:
	if _card == null:
		return
	var available := size.x - CARD_MARGIN * 2.0
	if available <= 0.0:
		available = CARD_MAX_WIDTH
	_card.custom_minimum_size = Vector2(clampf(available, CARD_MIN_WIDTH, CARD_MAX_WIDTH), 0.0)


func _ensure_built() -> void:
	if _built:
		return
	_built = true
	mouse_filter = Control.MOUSE_FILTER_STOP
	theme = _build_theme()
	_edit_normal = _make_style(COLOR_SURFACE_CONTAINER_LOWEST, 4, 1, COLOR_OUTLINE_VARIANT, 14.0, 12.0)
	_edit_focus = _make_style(Color.TRANSPARENT, 4, 2, COLOR_PRIMARY)
	_edit_error_normal = _make_style(COLOR_SURFACE_CONTAINER_LOWEST, 4, 1, COLOR_ERROR, 14.0, 12.0)
	_edit_error_focus = _make_style(Color.TRANSPARENT, 4, 2, COLOR_ERROR)
	_edit_read_only = _make_style(COLOR_SURFACE_CONTAINER, 4, 1, COLOR_OUTLINE_VARIANT, 14.0, 12.0)

	var scrim := ColorRect.new()
	scrim.name = "Scrim"
	scrim.color = COLOR_SCRIM
	scrim.mouse_filter = Control.MOUSE_FILTER_STOP
	scrim.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	add_child(scrim)

	var margin := MarginContainer.new()
	margin.name = "Margin"
	margin.mouse_filter = Control.MOUSE_FILTER_IGNORE
	margin.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	margin.add_theme_constant_override("margin_left", int(CARD_MARGIN))
	margin.add_theme_constant_override("margin_right", int(CARD_MARGIN))
	margin.add_theme_constant_override("margin_top", int(CARD_MARGIN))
	margin.add_theme_constant_override("margin_bottom", int(CARD_MARGIN))
	add_child(margin)

	var center := CenterContainer.new()
	center.name = "Center"
	center.mouse_filter = Control.MOUSE_FILTER_IGNORE
	margin.add_child(center)

	_card = PanelContainer.new()
	_card.name = "Card"
	_card.mouse_filter = Control.MOUSE_FILTER_STOP
	_card.custom_minimum_size = Vector2(CARD_MAX_WIDTH, 0.0)
	var card_style := _make_style(COLOR_SURFACE_CONTAINER_HIGH, 28, 0, Color.TRANSPARENT, 24.0, 24.0)
	card_style.shadow_color = Color(0.0, 0.0, 0.0, 0.22)
	card_style.shadow_size = 24
	card_style.shadow_offset = Vector2(0.0, 8.0)
	_card.add_theme_stylebox_override("panel", card_style)
	center.add_child(_card)

	var layout := VBoxContainer.new()
	layout.name = "Layout"
	layout.add_theme_constant_override("separation", 14)
	_card.add_child(layout)

	var header := HBoxContainer.new()
	header.name = "Header"
	header.add_theme_constant_override("separation", 8)
	layout.add_child(header)

	_title_label = Label.new()
	_title_label.text = "登录"
	_title_label.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_title_label.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	_title_label.add_theme_font_override("font", _font_bold)
	_title_label.add_theme_font_size_override("font_size", 24)
	_title_label.add_theme_color_override("font_color", COLOR_ON_SURFACE)
	header.add_child(_title_label)

	_close_button = Button.new()
	_close_button.name = "CloseButton"
	_close_button.text = "×"
	_close_button.tooltip_text = "关闭"
	_close_button.custom_minimum_size = Vector2(40, 40)
	_close_button.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	_close_button.mouse_default_cursor_shape = Control.CURSOR_POINTING_HAND
	_apply_icon_button_style(_close_button)
	_close_button.pressed.connect(close)
	header.add_child(_close_button)

	_subtitle_label = Label.new()
	_subtitle_label.text = "使用 lpservice 账号登录"
	_subtitle_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_subtitle_label.add_theme_font_size_override("font_size", 14)
	_subtitle_label.add_theme_color_override("font_color", COLOR_ON_SURFACE_VARIANT)
	layout.add_child(_subtitle_label)

	_email_edit = _build_text_field(layout, "邮箱", "alice@example.com", false)
	_email_edit.max_length = 254
	_email_edit.text_submitted.connect(_on_email_submitted)
	_email_edit.text_changed.connect(_on_field_changed)

	_password_edit = _build_text_field(layout, "密码", "请输入密码", true)
	_password_edit.max_length = 256
	_password_edit.text_submitted.connect(_on_password_submitted)
	_password_edit.text_changed.connect(_on_field_changed)

	_error_panel = PanelContainer.new()
	_error_panel.name = "ErrorPanel"
	_error_panel.visible = false
	_error_panel.add_theme_stylebox_override(
		"panel",
		_make_style(COLOR_ERROR_CONTAINER, 12, 0, Color.TRANSPARENT, 12.0, 10.0)
	)
	layout.add_child(_error_panel)
	_error_label = Label.new()
	_error_label.name = "ErrorLabel"
	_error_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_error_label.add_theme_font_size_override("font_size", 13)
	_error_label.add_theme_color_override("font_color", COLOR_ON_ERROR_CONTAINER)
	_error_panel.add_child(_error_label)

	_login_button = Button.new()
	_login_button.name = "LoginButton"
	_login_button.text = "登录"
	_login_button.custom_minimum_size = Vector2(0, 44)
	_login_button.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_login_button.mouse_default_cursor_shape = Control.CURSOR_POINTING_HAND
	_apply_filled_button_style(_login_button)
	_login_button.pressed.connect(submit_login)
	layout.add_child(_login_button)

	var links := HBoxContainer.new()
	links.name = "Links"
	links.alignment = BoxContainer.ALIGNMENT_CENTER
	links.add_theme_constant_override("separation", 2)
	layout.add_child(links)

	_forgot_button = _make_text_button("忘记密码")
	_forgot_button.name = "ForgotPasswordButton"
	_forgot_button.tooltip_text = "在浏览器中打开忘记密码页面"
	_forgot_button.pressed.connect(_on_forgot_pressed)
	links.add_child(_forgot_button)

	var separator := Label.new()
	separator.text = "·"
	separator.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	separator.add_theme_color_override("font_color", COLOR_OUTLINE)
	links.add_child(separator)

	_register_button = _make_text_button("注册账号")
	_register_button.name = "RegisterButton"
	_register_button.tooltip_text = "在浏览器中打开注册页面"
	_register_button.pressed.connect(_on_register_pressed)
	links.add_child(_register_button)

	resized.connect(_update_card_width)


func _build_theme() -> Theme:
	_font_regular = _make_system_font(400)
	_font_medium = _make_system_font(500)
	_font_bold = _make_system_font(700)
	var dialog_theme := Theme.new()
	dialog_theme.default_font = _font_regular
	dialog_theme.default_font_size = 14
	return dialog_theme


func _make_system_font(weight: int) -> SystemFont:
	var font := SystemFont.new()
	font.font_names = PackedStringArray(FONT_NAMES)
	font.font_weight = weight
	font.allow_system_fallback = true
	return font


func _build_text_field(parent: Control, label_text: String, placeholder: String, secret: bool) -> LineEdit:
	var field := VBoxContainer.new()
	field.add_theme_constant_override("separation", 6)
	parent.add_child(field)

	var label := Label.new()
	label.text = label_text
	label.add_theme_font_override("font", _font_medium)
	label.add_theme_font_size_override("font_size", 12)
	label.add_theme_color_override("font_color", COLOR_ON_SURFACE_VARIANT)
	field.add_child(label)

	var edit := LineEdit.new()
	edit.placeholder_text = placeholder
	edit.secret = secret
	if secret:
		edit.secret_character = "•"
	edit.custom_minimum_size = Vector2(0, 52)
	edit.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	edit.add_theme_stylebox_override("normal", _edit_normal)
	edit.add_theme_stylebox_override("focus", _edit_focus)
	edit.add_theme_stylebox_override("read_only", _edit_read_only)
	edit.add_theme_color_override("font_color", COLOR_ON_SURFACE)
	edit.add_theme_color_override("font_placeholder_color", Color(COLOR_ON_SURFACE_VARIANT, 0.65))
	edit.add_theme_color_override("font_uneditable_color", Color(COLOR_ON_SURFACE, 0.38))
	edit.add_theme_color_override("caret_color", COLOR_PRIMARY)
	edit.add_theme_color_override("selection_color", Color(COLOR_PRIMARY, 0.24))
	edit.add_theme_color_override("font_selected_color", COLOR_ON_SURFACE)
	edit.add_theme_font_size_override("font_size", 14)
	field.add_child(edit)
	return edit


func _make_text_button(text: String) -> Button:
	var button := Button.new()
	button.text = text
	button.custom_minimum_size = Vector2(0, 40)
	button.mouse_default_cursor_shape = Control.CURSOR_POINTING_HAND
	_apply_text_button_style(button)
	return button


func _make_style(
	bg: Color,
	radius: int,
	border_width: int = 0,
	border_color: Color = Color.TRANSPARENT,
	margin_h: float = 0.0,
	margin_v: float = 0.0
) -> StyleBoxFlat:
	var style := StyleBoxFlat.new()
	style.bg_color = bg
	style.set_corner_radius_all(radius)
	style.set_border_width_all(border_width)
	style.border_color = border_color
	style.content_margin_left = margin_h
	style.content_margin_right = margin_h
	style.content_margin_top = margin_v
	style.content_margin_bottom = margin_v
	style.anti_aliasing = true
	return style


func _make_focus_ring(radius: int, color: Color) -> StyleBoxFlat:
	var style := _make_style(Color.TRANSPARENT, radius, 2, color)
	style.set_expand_margin_all(2.0)
	return style


func _apply_filled_button_style(button: Button) -> void:
	var hover := COLOR_PRIMARY.lerp(COLOR_ON_PRIMARY, 0.08)
	var pressed := COLOR_PRIMARY.lerp(COLOR_ON_PRIMARY, 0.12)
	button.add_theme_stylebox_override("normal", _make_style(COLOR_PRIMARY, 22, 0, Color.TRANSPARENT, 24.0, 10.0))
	button.add_theme_stylebox_override("hover", _make_style(hover, 22, 0, Color.TRANSPARENT, 24.0, 10.0))
	button.add_theme_stylebox_override("pressed", _make_style(pressed, 22, 0, Color.TRANSPARENT, 24.0, 10.0))
	button.add_theme_stylebox_override("hover_pressed", _make_style(pressed, 22, 0, Color.TRANSPARENT, 24.0, 10.0))
	button.add_theme_stylebox_override("disabled", _make_style(Color(COLOR_ON_SURFACE, 0.12), 22, 0, Color.TRANSPARENT, 24.0, 10.0))
	button.add_theme_stylebox_override("focus", _make_focus_ring(24, Color(COLOR_PRIMARY, 0.6)))
	button.add_theme_font_override("font", _font_medium)
	button.add_theme_font_size_override("font_size", 14)
	for key in ["font_color", "font_hover_color", "font_pressed_color", "font_hover_pressed_color", "font_focus_color"]:
		button.add_theme_color_override(key, COLOR_ON_PRIMARY)
	button.add_theme_color_override("font_disabled_color", Color(COLOR_ON_SURFACE, 0.38))


func _apply_text_button_style(button: Button) -> void:
	button.add_theme_stylebox_override("normal", _make_style(Color.TRANSPARENT, 20, 0, Color.TRANSPARENT, 14.0, 8.0))
	button.add_theme_stylebox_override("hover", _make_style(Color(COLOR_PRIMARY, 0.08), 20, 0, Color.TRANSPARENT, 14.0, 8.0))
	button.add_theme_stylebox_override("pressed", _make_style(Color(COLOR_PRIMARY, 0.12), 20, 0, Color.TRANSPARENT, 14.0, 8.0))
	button.add_theme_stylebox_override("hover_pressed", _make_style(Color(COLOR_PRIMARY, 0.12), 20, 0, Color.TRANSPARENT, 14.0, 8.0))
	button.add_theme_stylebox_override("disabled", _make_style(Color.TRANSPARENT, 20, 0, Color.TRANSPARENT, 14.0, 8.0))
	button.add_theme_stylebox_override("focus", _make_focus_ring(22, Color(COLOR_PRIMARY, 0.5)))
	button.add_theme_font_override("font", _font_medium)
	button.add_theme_font_size_override("font_size", 14)
	for key in ["font_color", "font_hover_color", "font_pressed_color", "font_hover_pressed_color", "font_focus_color"]:
		button.add_theme_color_override(key, COLOR_PRIMARY)
	button.add_theme_color_override("font_disabled_color", Color(COLOR_ON_SURFACE, 0.38))


func _apply_icon_button_style(button: Button) -> void:
	button.add_theme_stylebox_override("normal", _make_style(Color.TRANSPARENT, 20, 0, Color.TRANSPARENT, 8.0, 8.0))
	button.add_theme_stylebox_override("hover", _make_style(Color(COLOR_ON_SURFACE, 0.08), 20, 0, Color.TRANSPARENT, 8.0, 8.0))
	button.add_theme_stylebox_override("pressed", _make_style(Color(COLOR_ON_SURFACE, 0.12), 20, 0, Color.TRANSPARENT, 8.0, 8.0))
	button.add_theme_stylebox_override("hover_pressed", _make_style(Color(COLOR_ON_SURFACE, 0.12), 20, 0, Color.TRANSPARENT, 8.0, 8.0))
	button.add_theme_stylebox_override("disabled", _make_style(Color.TRANSPARENT, 20, 0, Color.TRANSPARENT, 8.0, 8.0))
	button.add_theme_stylebox_override("focus", _make_focus_ring(22, Color(COLOR_PRIMARY, 0.5)))
	button.add_theme_font_override("font", _font_regular)
	button.add_theme_font_size_override("font_size", 22)
	for key in ["font_color", "font_hover_color", "font_pressed_color", "font_hover_pressed_color", "font_focus_color"]:
		button.add_theme_color_override(key, COLOR_ON_SURFACE_VARIANT)
	button.add_theme_color_override("font_disabled_color", Color(COLOR_ON_SURFACE, 0.38))
