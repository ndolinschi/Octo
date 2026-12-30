//! CI helper: verify a Tauri updater `.sig` (base64) against a tarball with a `.pub` (base64).
use std::{env, fs, process};

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() != 4 {
        eprintln!("usage: verify-updater-sig <tarball> <sig-file> <pubkey-file>");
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
    let pk = minisign_verify::PublicKey::decode(pub_b64.trim()).unwrap_or_else(|e| {
        eprintln!("decode pubkey: {e}");
        process::exit(1);
    });
    let sig = minisign_verify::Signature::decode(sig_b64.trim()).unwrap_or_else(|e| {
        eprintln!("decode sig: {e}");
        process::exit(1);
    });
    pk.verify(&data, &sig, false).unwrap_or_else(|e| {
        eprintln!("verify: {e}");
        process::exit(1);
    });
    println!("tauri updater signature OK");
}
