//! `sweep.exe`: the app entry of Sweep's package, and a terminal shortcut.
//!   sweep clean|deep|preview [folder] [--yes] [--pause]
//! Runs `node cli/sweep.ts …` from the installed copy, using the node.exe the installer found.
use std::path::PathBuf;
use std::process::{Command, ExitCode};

fn main() -> ExitCode {
    let exe = std::env::current_exe().unwrap_or_default();
    let dir = exe.parent().map(PathBuf::from).unwrap_or_default();
    let node = match std::fs::read_to_string(dir.join("node-path.txt")) {
        Ok(path) => path.trim().to_string(),
        Err(_) => {
            eprintln!("Sweep isn't fully installed (node-path.txt is missing). Run the installer again.");
            return ExitCode::from(1);
        }
    };
    let cli = dir.parent().unwrap_or(&dir).join("cli").join("sweep.ts");
    match Command::new(&node).arg("--no-warnings").arg(&cli).args(std::env::args_os().skip(1)).status() {
        Ok(status) => ExitCode::from(status.code().unwrap_or(1).clamp(0, 255) as u8),
        Err(error) => {
            eprintln!("Couldn't start Node.js at {node}: {error}");
            ExitCode::from(1)
        }
    }
}
