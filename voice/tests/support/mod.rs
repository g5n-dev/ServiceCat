// Match voice:prepare even when Cargo runs from the voice directory.
pub fn whisper_model() -> String {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join(
            std::env::var_os("SERVICECAT_DATA")
                .filter(|dir| !dir.is_empty())
                .unwrap_or_else(|| ".data".into()),
        )
        .join("models/ggml-base.bin")
        .into_os_string()
        .into_string()
        .expect("UTF-8 model path")
}
