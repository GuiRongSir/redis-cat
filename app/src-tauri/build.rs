fn main() {
    // Icons are embedded when `generate_context!` expands, so a change to the
    // icon files must invalidate the build even when tauri.conf.json is untouched.
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build();
}
