use std::path::PathBuf;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let repository_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let proto_root = repository_root.join("proto");
    let protos = [
        proto_root.join("forumkit/core/v1/core.proto"),
        proto_root.join("forumkit/solver/v1/solver.proto"),
        proto_root.join("forumkit/mailer/v1/mailer.proto"),
    ];
    let protoc = protoc_bin_vendored::protoc_bin_path()?;
    let mut config = tonic_prost_build::Config::new();
    config.protoc_executable(protoc);
    tonic_prost_build::configure().compile_with_config(config, &protos, &[proto_root])?;

    println!("cargo:rerun-if-changed=../../proto");
    Ok(())
}
