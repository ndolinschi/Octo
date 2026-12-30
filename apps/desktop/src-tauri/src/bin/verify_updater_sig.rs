//! CI helper: verify a Tauri updater `.sig` against a tarball (same rules as `tauri-plugin-updater`).
use std::{env, fs, process};

use base64::{engine::general_purpose::STANDARD, Engine};

fn base64_to_string(base64_string: &str) -> Result<String, String> {
    let decoded = STANDARD
        .decode(base64_string.trim())
        .map_err(|e| format!("base64 decode: {e}"))?;
    String::from_utf8(decoded).map_err(|e| format!("utf8: {e}"))
}

fn signed_version(trusted_comment: &str) -> Option<&str> {
    trusted_comment
        .split('\t')
        .find_map(|field| field.strip_prefix("version:"))
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() != 5 {
        eprintln!(
            "usage: verify-updater-sig <tarball> <sig-file> <pubkey-file> <announced-version>"
        );
        process::exit(2);
    }
    let data = fs::read(&args[1]).unwrap_or_else(|e| {
        eprintln!("read tarball: {e}");
        process::exit(1);
    });
    let sig_b64 = fs::read_to_string(&args[2]).unwrap_or_else(|e| {
        eprintln!("read sig: {e}");
        process::exit(1);
    });
    let pub_b64 = fs::read_to_string(&args[3]).unwrap_or_else(|e| {
        eprintln!("read pubkey: {e}");
        process::exit(1);
    });
    let announced = args[4].trim_start_matches('v');

    let pub_key_decoded = base64_to_string(&pub_b64).unwrap_or_else(|e| {
        eprintln!("decode pubkey wrapper: {e}");
        process::exit(1);
    });
    let pk = minisign_verify::PublicKey::decode(pub_key_decoded.trim()).unwrap_or_else(|e| {
        eprintln!("decode pubkey: {e}");
        process::exit(1);
    });
    let signature_decoded = base64_to_string(&sig_b64).unwrap_or_else(|e| {
        eprintln!("decode sig wrapper: {e}");
        process::exit(1);
    });
    let sig = minisign_verify::Signature::decode(signature_decoded.trim()).unwrap_or_else(|e| {
        eprintln!("decode sig: {e}");
        process::exit(1);
    });

    pk.verify(&data, &sig, true).unwrap_or_else(|e| {
        eprintln!("verify: {e}");
        process::exit(1);
    });

    let trusted = sig.trusted_comment().unwrap_or("");
    if let Some(signed) = signed_version(trusted) {
        let signed_v = signed.trim_start_matches('v');
        if signed_v != announced {
            eprintln!("signed version {signed_v} != announced {announced}");
            process::exit(1);
        }
    } else {
        eprintln!("signature missing version in trusted comment");
        process::exit(1);
    }

    println!("tauri updater signature OK");
}
