import '../crypto/protocol.dart';

/// Typed views of API responses. Parsing fails with a FormatException that the error mapper
/// turns into a friendly message, instead of a cast error deep inside a flow.
T _field<T>(Map<String, dynamic> json, String key) {
  final value = json[key];
  if (value is T) return value;
  throw FormatException('unexpected response field $key');
}

KdfParams _kdf(Map<String, dynamic> json) => KdfParams.fromJson(_field<Map<String, dynamic>>(json, 'kdf'));

class Prelogin {
  Prelogin.fromJson(Map<String, dynamic> json) : kdf = _kdf(json), salt = _field<String>(json, 'salt');

  final KdfParams kdf;
  final String salt;
}

/// Response of register and login.
class SignedIn {
  SignedIn.fromJson(Map<String, dynamic> json)
    : username = _field<String>(_field<Map<String, dynamic>>(json, 'user'), 'username'),
      kdf = _kdf(json),
      salt = _field<String>(json, 'salt'),
      wrappedVaultKey = _field<String>(json, 'wrappedVaultKey'),
      token = _field<String>(json, 'token');

  final String username;
  final KdfParams kdf;
  final String salt;
  final String wrappedVaultKey;
  final String token;
}

class Unlocked {
  Unlocked.fromJson(Map<String, dynamic> json)
    : kdf = _kdf(json),
      salt = _field<String>(json, 'salt'),
      wrappedVaultKey = _field<String>(json, 'wrappedVaultKey'),
      token = json['token'] is String ? json['token'] as String : null;

  final KdfParams kdf;
  final String salt;
  final String wrappedVaultKey;
  final String? token;
}

class Me {
  Me.fromJson(Map<String, dynamic> json)
    : username = _field<String>(json, 'username'),
      kdf = _kdf(json),
      salt = _field<String>(json, 'salt');

  final String username;
  final KdfParams kdf;
  final String salt;
}

class CredentialRow {
  CredentialRow.fromJson(Map<String, dynamic> json)
    : id = _field<String>(json, 'id'),
      meta = _field<String>(json, 'meta'),
      secret = _field<String>(json, 'secret'),
      folderId = json['folderId'] is String ? json['folderId'] as String : null;

  final String id;
  final String meta;
  final String secret;

  /// Null when the credential is in no folder, and always null from servers without folders.
  final String? folderId;
}

class FolderRow {
  FolderRow.fromJson(Map<String, dynamic> json) : id = _field<String>(json, 'id'), name = _field<String>(json, 'name');

  final String id;
  final String name;
}

class OidcExchange {
  OidcExchange.fromJson(Map<String, dynamic> json)
    : token = _field<String>(json, 'token'),
      pending = json['state'] == 'pending',
      suggestedUsername = json['suggestedUsername'] is String ? json['suggestedUsername'] as String : null;

  final String token;
  final bool pending;
  final String? suggestedUsername;
}

class SessionInfo {
  SessionInfo.fromJson(Map<String, dynamic> json)
    : id = _field<String>(json, 'id'),
      current = json['current'] == true,
      locked = json['state'] == 'pre_auth',
      userAgent = json['userAgent'] is String ? json['userAgent'] as String : null,
      client = json['client'] is String ? json['client'] as String : null,
      lastSeenAt = DateTime.parse(_field<String>(json, 'lastSeenAt'));

  final String id;
  final bool current;
  final bool locked;
  final String? userAgent;

  /// `web`, `mobile` or `extension`, null for sessions created before the server recorded it.
  final String? client;
  final DateTime lastSeenAt;
}

class NoteRow {
  NoteRow.fromJson(Map<String, dynamic> json)
    : id = _field<String>(json, 'id'),
      meta = _field<String>(json, 'meta'),
      secret = json['secret'] is String ? json['secret'] as String : null,
      version = _field<int>(json, 'version');

  final String id;
  final String meta;

  /// Only present when one note is fetched. The list carries titles alone.
  final String? secret;
  final int version;
}

class FileRow {
  FileRow.fromJson(Map<String, dynamic> json)
    : id = _field<String>(json, 'id'),
      meta = _field<String>(json, 'meta'),
      wrappedKey = _field<String>(json, 'wrappedKey'),
      size = _field<int>(json, 'size'),
      credentialId = json['credentialId'] is String ? json['credentialId'] as String : null,
      state = _field<String>(json, 'state');

  final String id;
  final String meta;
  final String wrappedKey;

  /// Ciphertext length in bytes.
  final int size;
  final String? credentialId;
  final String state;

  FileRow withCredential(String? id) => FileRow._(this.id, meta, wrappedKey, size, id, state);

  FileRow._(this.id, this.meta, this.wrappedKey, this.size, this.credentialId, this.state);
}

class StorageUsage {
  StorageUsage.fromJson(Map<String, dynamic> json)
    : filesEnabled = json['filesEnabled'] == true,
      bytesUsed = _field<int>(json, 'bytesUsed'),
      bytesQuota = _field<int>(json, 'bytesQuota'),
      maxFileBytes = _field<int>(json, 'maxFileBytes'),
      fileCount = _field<int>(json, 'fileCount'),
      maxFiles = _field<int>(json, 'maxFiles'),
      noteCount = _field<int>(json, 'noteCount'),
      maxNotes = _field<int>(json, 'maxNotes');

  final bool filesEnabled;
  final int bytesUsed;
  final int bytesQuota;

  /// Largest plaintext file the server accepts.
  final int maxFileBytes;
  final int fileCount;
  final int maxFiles;
  final int noteCount;
  final int maxNotes;
}
