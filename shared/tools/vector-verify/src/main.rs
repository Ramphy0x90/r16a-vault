//! Independent check of `shared/crypto-test-vectors.json`.
//!
//! The vectors are produced with libsodium. This tool recomputes them with RustCrypto
//! implementations of Argon2id, BLAKE2b and XChaCha20-Poly1305, so a mistake in how the
//! generator drives libsodium cannot silently become the reference both clients test
//! against. TOTP vectors are already pinned to RFC 6238 by the generator. File content
//! streams are opened with dryoc, a pure Rust secretstream implementation independent of
//! libsodium.

use std::{fs, process::ExitCode};

use argon2::{Algorithm, Argon2, Params, Version};
use blake2::{Blake2bMac, digest::Mac};
use chacha20poly1305::{
    XChaCha20Poly1305, XNonce,
    aead::{Aead, KeyInit, Payload},
    consts::U32,
};
use dryoc::dryocstream::{DryocStream, Tag};
use serde_json::Value;
use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

fn h(v: &Value) -> Vec<u8> {
    hex::decode(v.as_str().expect("hex string")).expect("valid hex")
}

fn s(v: &Value) -> &str {
    v.as_str().expect("string")
}

/// Mirrors libsodium `crypto_kdf_derive_from_key`, which is keyed BLAKE2b with the subkey
/// id as a little endian salt and the context as the personalisation, both zero padded.
fn kdf(master: &[u8], id: u64, ctx: &str) -> Vec<u8> {
    let mut salt = [0u8; 16];
    salt[..8].copy_from_slice(&id.to_le_bytes());
    let mut persona = [0u8; 16];
    persona[..8].copy_from_slice(ctx.as_bytes());
    let mac = Blake2bMac::<U32>::new_with_salt_and_personal(Some(master), &salt, &persona)
        .expect("valid lengths");
    mac.finalize().into_bytes().to_vec()
}

fn argon(password: &str, salt: &[u8], ops: u32, mem: u64) -> Vec<u8> {
    let params =
        Params::new(u32::try_from(mem / 1024).expect("fits"), ops, 1, Some(32)).expect("params");
    let mut out = vec![0u8; 32];
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(
            password.nfc().collect::<String>().as_bytes(),
            salt,
            &mut out,
        )
        .expect("argon2");
    out
}

fn seal(key: &[u8], plaintext: &[u8], aad: &str, nonce: &[u8]) -> Vec<u8> {
    let cipher = XChaCha20Poly1305::new_from_slice(key).expect("key length");
    let nonce = XNonce::try_from(nonce).expect("nonce length");
    let ct = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: plaintext,
                aad: aad.as_bytes(),
            },
        )
        .expect("encrypt");
    [vec![0x01], nonce.to_vec(), ct].concat()
}

fn open(key: &[u8], blob: &[u8], aad: &str) -> Option<Vec<u8>> {
    if blob.len() < 41 || blob[0] != 0x01 {
        return None;
    }
    let cipher = XChaCha20Poly1305::new_from_slice(key).ok()?;
    let nonce = XNonce::try_from(&blob[1..25]).ok()?;
    cipher
        .decrypt(
            &nonce,
            Payload {
                msg: &blob[25..],
                aad: aad.as_bytes(),
            },
        )
        .ok()
}

const CHUNK: usize = 65536;
const CHUNK_CT: usize = CHUNK + 17;

/// Reverses libsodium `sodium_pad` (ISO/IEC 7816-4), which ends the data with 0x80 followed
/// only by zeros up to the block size.
fn unpad(block: &[u8]) -> Option<Vec<u8>> {
    let end = block.iter().rposition(|&b| b != 0)?;
    (block[end] == 0x80).then(|| block[..end].to_vec())
}

/// Opens a file content stream under every rule of DOCUMENTS_SPEC 3.5, or returns None.
fn open_stream(key: &[u8], file_id: &str, ct: &[u8]) -> Option<Vec<u8>> {
    if ct.len() < 25 + CHUNK_CT || ct[0] != 0x01 || !(ct.len() - 25).is_multiple_of(CHUNK_CT) {
        return None;
    }
    let key: [u8; 32] = key.try_into().ok()?;
    let header: [u8; 24] = ct[1..25].try_into().ok()?;
    let mut stream = DryocStream::init_pull(&key, &header);
    let ad = format!("r16a-vault:file:v1:{file_id}:content");
    let chunks: Vec<&[u8]> = ct[25..].chunks(CHUNK_CT).collect();
    let mut out = Vec::new();
    for (i, chunk) in chunks.iter().enumerate() {
        let (plain, tag) = stream.pull_to_vec(*chunk, Some(ad.as_bytes())).ok()?;
        let last = i + 1 == chunks.len();
        match (last, tag) {
            (false, Tag::Message) => out.extend_from_slice(&plain),
            (true, Tag::Final) => out.extend(unpad(&plain)?),
            _ => return None,
        }
    }
    Some(out)
}

fn rule_plain(len: usize) -> Vec<u8> {
    (0..len).map(|i| ((i * 31 + 7) & 0xff) as u8).collect()
}

fn sha256_hex(b: &[u8]) -> String {
    hex::encode(Sha256::digest(b))
}

fn main() -> ExitCode {
    let path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| String::from("../../crypto-test-vectors.json"));
    let v: Value =
        serde_json::from_str(&fs::read_to_string(&path).expect("read vectors")).expect("json");
    let mut failures = Vec::new();
    let mut check = |name: &str, ok: bool| {
        println!("{} {name}", if ok { "ok  " } else { "FAIL" });
        if !ok {
            failures.push(name.to_owned());
        }
    };

    for c in v["argon2id"].as_array().expect("array") {
        let name = s(&c["name"]);
        let pw = s(&c["password"]);
        check(
            &format!("argon2id {name} nfc bytes"),
            pw.nfc().collect::<String>().as_bytes() == h(&c["passwordNfcUtf8Hex"]),
        );
        let mk = argon(
            pw,
            &h(&c["saltHex"]),
            c["opslimit"].as_u64().expect("ops") as u32,
            c["memlimit"].as_u64().expect("mem"),
        );
        check(
            &format!("argon2id {name} master key"),
            mk == h(&c["masterKeyHex"]),
        );
        check(
            &format!("argon2id {name} auth key"),
            kdf(&mk, 1, "r16aauth") == h(&c["authKeyHex"]),
        );
        check(
            &format!("argon2id {name} wrap key"),
            kdf(&mk, 2, "r16awrap") == h(&c["wrapKeyHex"]),
        );
    }

    let k = &v["kdf"];
    check(
        "kdf auth key",
        kdf(&h(&k["masterKeyHex"]), 1, "r16aauth") == h(&k["authKeyHex"]),
    );
    check(
        "kdf wrap key",
        kdf(&h(&k["masterKeyHex"]), 2, "r16awrap") == h(&k["wrapKeyHex"]),
    );

    let w = &v["wrap"];
    let wrapped = seal(
        &h(&w["wrapKeyHex"]),
        &h(&w["vaultKeyHex"]),
        s(&w["aad"]),
        &h(&w["nonceHex"]),
    );
    check("wrap blob", wrapped == h(&w["blobHex"]));
    check(
        "wrap opens",
        open(&h(&w["wrapKeyHex"]), &wrapped, s(&w["aad"])) == Some(h(&w["vaultKeyHex"])),
    );

    let c = &v["credential"];
    let vk = h(&c["vaultKeyHex"]);
    for field in ["meta", "secret"] {
        let f = &c[field];
        let blob = seal(
            &vk,
            s(&f["plaintext"]).as_bytes(),
            s(&f["aad"]),
            &h(&f["nonceHex"]),
        );
        check(
            &format!("credential {field} blob"),
            blob == h(&f["blobHex"]),
        );
        let expected_aad = format!("r16a-vault:cred:v1:{}:{field}", s(&c["credentialId"]));
        check(
            &format!("credential {field} aad"),
            s(&f["aad"]) == expected_aad,
        );
    }

    let f = &v["folder"];
    let blob = seal(
        &h(&f["vaultKeyHex"]),
        s(&f["plaintext"]).as_bytes(),
        s(&f["aad"]),
        &h(&f["nonceHex"]),
    );
    check("folder name blob", blob == h(&f["blobHex"]));
    let expected_aad = format!("r16a-vault:folder:v1:{}:name", s(&f["folderId"]));
    check("folder name aad", s(&f["aad"]) == expected_aad);
    check(
        "folder name opens",
        open(&h(&f["vaultKeyHex"]), &blob, s(&f["aad"])).as_deref()
            == Some(s(&f["plaintext"]).as_bytes()),
    );

    let nt = &v["note"];
    for field in ["meta", "secret"] {
        let f = &nt[field];
        let blob = seal(
            &h(&nt["vaultKeyHex"]),
            s(&f["plaintext"]).as_bytes(),
            s(&f["aad"]),
            &h(&f["nonceHex"]),
        );
        check(&format!("note {field} blob"), blob == h(&f["blobHex"]));
        let expected_aad = format!("r16a-vault:note:v1:{}:{field}", s(&nt["noteId"]));
        check(&format!("note {field} aad"), s(&f["aad"]) == expected_aad);
    }

    let fk = &v["fileKey"];
    let wrapped = seal(
        &h(&fk["vaultKeyHex"]),
        &h(&fk["fileKeyHex"]),
        s(&fk["aad"]),
        &h(&fk["nonceHex"]),
    );
    check(
        "file key wrap blob",
        wrapped == h(&fk["blobHex"]) && wrapped.len() == 73,
    );
    check(
        "file key aad",
        s(&fk["aad"]) == format!("r16a-vault:filekey:v1:{}", s(&fk["fileId"])),
    );

    let fm = &v["fileMeta"];
    let blob = seal(
        &h(&fm["vaultKeyHex"]),
        s(&fm["plaintext"]).as_bytes(),
        s(&fm["aad"]),
        &h(&fm["nonceHex"]),
    );
    check("file meta blob", blob == h(&fm["blobHex"]));
    check(
        "file meta aad",
        s(&fm["aad"]) == format!("r16a-vault:file:v1:{}:meta", s(&fm["fileId"])),
    );

    let fc = &v["fileContent"];
    let file_key = h(&fc["fileKeyHex"]);
    let file_id = s(&fc["fileId"]);
    let dir = std::path::Path::new(&path)
        .parent()
        .expect("vectors directory")
        .to_path_buf();
    let read = |e: &Value| fs::read(dir.join(s(&e["file"]))).expect("read stream vector");
    for name in ["multiChunk", "empty"] {
        let e = &fc[name];
        let ct = read(e);
        check(
            &format!("file content {name} ciphertext hash"),
            sha256_hex(&ct) == s(&e["ciphertextSha256Hex"]),
        );
        let len = e["plaintextLength"].as_u64().expect("length") as usize;
        check(
            &format!("file content {name} length"),
            ct.len() == 25 + CHUNK_CT * (len / CHUNK + 1),
        );
        let plain = open_stream(&file_key, file_id, &ct);
        check(
            &format!("file content {name} opens"),
            plain.as_deref() == Some(rule_plain(len).as_slice())
                && sha256_hex(&rule_plain(len)) == s(&e["plaintextSha256Hex"]),
        );
    }
    check(
        "file content without FINAL rejected",
        open_stream(&file_key, file_id, &read(&fc["noFinal"])).is_none(),
    );
    let base = read(&fc["multiChunk"]);
    let chunk = |i: usize| &base[25 + i * CHUNK_CT..25 + (i + 1) * CHUNK_CT];
    for t in fc["negativeTransforms"].as_array().expect("array") {
        let (ct, id): (Vec<u8>, &str) = match s(t) {
            "drop-last-chunk" => (base[..base.len() - CHUNK_CT].to_vec(), file_id),
            "drop-last-byte" => (base[..base.len() - 1].to_vec(), file_id),
            "append-byte" => ([base.as_slice(), &[0]].concat(), file_id),
            "swap-chunks-0-1" => (
                [&base[..25], chunk(1), chunk(0), chunk(2)].concat(),
                file_id,
            ),
            "wrong-file-id" => (base.clone(), s(&v["note"]["noteId"])),
            "version-0x02" => ([&[0x02], &base[1..]].concat(), file_id),
            other => panic!("unknown transform {other}"),
        };
        check(
            &format!("file content {} rejected", s(t)),
            open_stream(&file_key, id, &ct).is_none(),
        );
    }

    let n = &v["negative"];
    for case in n["cases"].as_array().expect("array") {
        let rejected = open(&h(&n["vaultKeyHex"]), &h(&case["blobHex"]), s(&case["aad"])).is_none();
        check(&format!("negative {} rejected", s(&case["name"])), rejected);
    }

    if failures.is_empty() {
        println!("all vectors verified independently");
        ExitCode::SUCCESS
    } else {
        eprintln!("{} vector checks failed", failures.len());
        ExitCode::FAILURE
    }
}
