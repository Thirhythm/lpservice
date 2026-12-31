class_name LpSessionStore
extends RefCounted

## Default session file location. The `.json` suffix is kept for compatibility
## with earlier SDK versions, but the file content is encrypted binary.
const DEFAULT_PATH := "user://lpservice/session.json"
## Plaintext magic prefix of the encrypted file format.
const FILE_MAGIC := "LPSESS"
const FILE_MAGIC_BYTES := 6
const HEADER_BYTES := 7 # magic (6) + format version (1)
const IV_BYTES := 16
const MAC_BYTES := 32
const MIN_ENCRYPTED_BYTES := HEADER_BYTES + IV_BYTES + 16 + MAC_BYTES
## Magic string stored inside the encrypted JSON envelope.
const FORMAT_MAGIC := "lpservice-session"
## Format version. Bump when the on-disk layout changes incompatibly.
const FORMAT_VERSION := 1
## Fixed namespace salt mixed into the device-bound key material.
const KEY_SALT := "lpservice.godot.session.v1:"

## Session file location. Defaults to `user://lpservice/session.json`.
var path: String
## Optional application-provided secret mixed into the encryption key.
## Leave empty to rely on `OS.get_unique_id()` + the fixed salt only.
var encryption_key: String = ""


func _init(p_path: String = DEFAULT_PATH, p_encryption_key: String = "") -> void:
	path = p_path
	encryption_key = p_encryption_key


## Sets an application-provided secret mixed into the encryption key. Returns self.
func set_encryption_key(p_key: String) -> LpSessionStore:
	encryption_key = p_key
	return self


## Writes the session dictionary encrypted at rest.
## File layout: `LPSESS` magic + version byte + 16-byte random IV +
## AES-256-CBC/PKCS7 ciphertext (UTF-8 JSON envelope `{format, version, payload}`)
## + 32-byte SHA-256 MAC over header, IV and ciphertext (encrypt-then-MAC).
func save_session(session: Dictionary) -> LpResult:
	var dir := path.get_base_dir()
	if dir != "" and not DirAccess.dir_exists_absolute(dir):
		var mkdir_err := DirAccess.make_dir_recursive_absolute(dir)
		if mkdir_err != OK:
			return LpResult.failure(LpError.new(
				LpError.FILE_IO_ERROR,
				"failed to create session directory: %s" % error_string(mkdir_err)
			))
	var envelope := {
		"format": FORMAT_MAGIC,
		"version": FORMAT_VERSION,
		"payload": JSON.stringify(session),
	}
	var padded := _pkcs7_pad(JSON.stringify(envelope).to_utf8_buffer())
	var iv := Crypto.new().generate_random_bytes(IV_BYTES)
	if iv.size() != IV_BYTES:
		return LpResult.failure(LpError.new(
			LpError.FILE_IO_ERROR,
			"failed to generate session encryption IV"
		))
	var aes := AESContext.new()
	if aes.start(AESContext.MODE_CBC_ENCRYPT, _derive_key("enc"), iv) != OK:
		return LpResult.failure(LpError.new(
			LpError.FILE_IO_ERROR,
			"failed to initialize session encryption"
		))
	var ciphertext := aes.update(padded)
	aes.finish()
	if ciphertext.size() != padded.size():
		return LpResult.failure(LpError.new(
			LpError.FILE_IO_ERROR,
			"failed to encrypt session data"
		))
	var header := FILE_MAGIC.to_utf8_buffer()
	header.append(FORMAT_VERSION)
	var output := header.duplicate()
	output.append_array(iv)
	output.append_array(ciphertext)
	output.append_array(_compute_mac(header, iv, ciphertext))
	var file := FileAccess.open(path, FileAccess.WRITE)
	if file == null:
		return LpResult.failure(LpError.new(
			LpError.FILE_IO_ERROR,
			"failed to write session: %s" % error_string(FileAccess.get_open_error())
		))
	file.store_buffer(output)
	file.close()
	return LpResult.success(null)


## Loads the session dictionary. A missing file returns an empty dictionary.
## Legacy plaintext JSON session files are read, returned and re-saved encrypted
## (best effort) so older installations migrate transparently.
## Corrupt/truncated/tampered files or a wrong key return `LpError.DECRYPTION_ERROR`.
func load_session() -> LpResult:
	if not FileAccess.file_exists(path):
		return LpResult.success({})
	var file := FileAccess.open(path, FileAccess.READ)
	if file == null:
		return LpResult.failure(LpError.new(
			LpError.FILE_IO_ERROR,
			"failed to read session: %s" % error_string(FileAccess.get_open_error())
		))
	var bytes := file.get_buffer(file.get_length())
	file.close()
	var magic := FILE_MAGIC.to_utf8_buffer()
	if bytes.size() >= magic.size() and _bytes_equal(bytes.slice(0, magic.size()), magic):
		return _load_encrypted(bytes)
	return _load_legacy_plaintext(bytes)


func clear_session() -> void:
	if FileAccess.file_exists(path):
		DirAccess.remove_absolute(path)


func _load_encrypted(bytes: PackedByteArray) -> LpResult:
	if bytes.size() < MIN_ENCRYPTED_BYTES:
		return _decryption_failure("session file is truncated")
	var version := bytes[HEADER_BYTES - 1]
	if version != FORMAT_VERSION:
		return _decryption_failure("unsupported session format version: %d" % version)
	var header := bytes.slice(0, HEADER_BYTES)
	var iv := bytes.slice(HEADER_BYTES, HEADER_BYTES + IV_BYTES)
	var mac_start := bytes.size() - MAC_BYTES
	var ciphertext := bytes.slice(HEADER_BYTES + IV_BYTES, mac_start)
	if ciphertext.is_empty() or (ciphertext.size() % 16) != 0:
		return _decryption_failure("session ciphertext is malformed")
	var mac := bytes.slice(mac_start, bytes.size())
	if not _bytes_equal(mac, _compute_mac(header, iv, ciphertext)):
		return _decryption_failure("session integrity check failed (corrupted file or wrong key)")
	var aes := AESContext.new()
	if aes.start(AESContext.MODE_CBC_DECRYPT, _derive_key("enc"), iv) != OK:
		return _decryption_failure("failed to initialize session decryption")
	var padded := aes.update(ciphertext)
	aes.finish()
	var plain := _pkcs7_unpad(padded)
	if plain.is_empty():
		return _decryption_failure("session padding is invalid")
	return _parse_envelope(plain.get_string_from_utf8())


func _load_legacy_plaintext(bytes: PackedByteArray) -> LpResult:
	var start := 0
	while start < bytes.size():
		var value := bytes[start]
		if value != 0x20 and value != 0x09 and value != 0x0A and value != 0x0D:
			break
		start += 1
	if start >= bytes.size() or bytes[start] != 0x7B: # '{' starts a JSON object
		return _decryption_failure("session file is corrupted or cannot be decrypted")
	var parsed: Variant = _parse_json(bytes.slice(start).get_string_from_utf8())
	if typeof(parsed) != TYPE_DICTIONARY:
		return _decryption_failure("session file is corrupted or cannot be decrypted")
	var session: Dictionary = parsed
	var migrated := save_session(session)
	if not migrated.ok:
		push_warning("LpSessionStore: failed to encrypt legacy session: %s" % migrated.error.message)
	return LpResult.success(session)


func _parse_envelope(text: String) -> LpResult:
	var parsed: Variant = _parse_json(text)
	if typeof(parsed) != TYPE_DICTIONARY:
		return _decryption_failure("unrecognized session envelope")
	var envelope: Dictionary = parsed
	if str(envelope.get("format", "")) != FORMAT_MAGIC:
		return _decryption_failure("unrecognized session file format")
	var version := int(envelope.get("version", 0))
	if version != FORMAT_VERSION:
		return _decryption_failure("unsupported session envelope version: %d" % version)
	var payload: Variant = envelope.get("payload")
	if typeof(payload) != TYPE_STRING:
		return _decryption_failure("session payload is missing")
	var session: Variant = _parse_json(str(payload))
	if typeof(session) != TYPE_DICTIONARY:
		return _decryption_failure("session payload is not a JSON object")
	return LpResult.success(session)


## Device-bound key material: SHA-256(salt + device id + optional app key + label).
## On the Web there is no device id (`OS.get_unique_id()` returns an empty string
## and logs an error), so it is treated as empty deterministically.
func _derive_key(label: String) -> PackedByteArray:
	var device_id := ""
	if not OS.has_feature("web"):
		device_id = OS.get_unique_id()
	var material := KEY_SALT + device_id + ":" + encryption_key + ":" + label
	var ctx := HashingContext.new()
	ctx.start(HashingContext.HASH_SHA256)
	ctx.update(material.to_utf8_buffer())
	return ctx.finish()


func _compute_mac(header: PackedByteArray, iv: PackedByteArray, ciphertext: PackedByteArray) -> PackedByteArray:
	var ctx := HashingContext.new()
	ctx.start(HashingContext.HASH_SHA256)
	ctx.update(_derive_key("mac"))
	ctx.update(header)
	ctx.update(iv)
	ctx.update(ciphertext)
	return ctx.finish()


func _pkcs7_pad(data: PackedByteArray) -> PackedByteArray:
	var pad_len := 16 - (data.size() % 16)
	var padded := data.duplicate()
	for i in range(pad_len):
		padded.append(pad_len)
	return padded


func _pkcs7_unpad(data: PackedByteArray) -> PackedByteArray:
	if data.is_empty() or (data.size() % 16) != 0:
		return PackedByteArray()
	var pad_len := data[data.size() - 1]
	if pad_len < 1 or pad_len > 16 or pad_len > data.size():
		return PackedByteArray()
	for i in range(data.size() - pad_len, data.size()):
		if data[i] != pad_len:
			return PackedByteArray()
	return data.slice(0, data.size() - pad_len)


static func _bytes_equal(a: PackedByteArray, b: PackedByteArray) -> bool:
	if a.size() != b.size():
		return false
	var diff := 0
	for i in range(a.size()):
		diff |= a[i] ^ b[i]
	return diff == 0


static func _parse_json(text: String) -> Variant:
	var json := JSON.new()
	if json.parse(text) != OK:
		return null
	return json.data


func _decryption_failure(message: String) -> LpResult:
	return LpResult.failure(LpError.new(LpError.DECRYPTION_ERROR, message))
