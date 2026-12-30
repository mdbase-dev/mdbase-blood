use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=MDBASE_BLOOD_LIB_DIR");
    let dir = env::var_os("MDBASE_BLOOD_LIB_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build"));
    let name = match env::var("CARGO_CFG_TARGET_OS").as_deref() {
        Ok("macos") => "libmdbase.dylib",
        Ok("linux") => "libmdbase.so",
        _ => panic!("expected a Linux or macOS mdbase shared library"),
    };
    let library = dir.join(name);
    println!("cargo:rerun-if-changed={}", library.display());
    // Cargo adds link paths under OUT_DIR to the loader path for tests and
    // examples. Deployed executables still need the matching library.
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::copy(&library, out.join(name)).unwrap_or_else(|err| {
        panic!(
            "{}: {err}. Run `make shared` in mdbase-blood or set MDBASE_BLOOD_LIB_DIR.",
            library.display()
        )
    });
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=dylib=mdbase");
}
