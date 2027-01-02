//! Fixture lookup for the test servers that answer from a directory.
use std::path::{Component, Path, PathBuf};

/// The file that `rel`, a `/`-separated request path, names under `root`.
///
/// Returns `None` when `rel` is empty or has a segment that is not a plain
/// name, and when the file is missing, is not a regular file, or resolves
/// outside `root`.
pub fn resolve_fixture(root: &Path, rel: &str) -> Option<PathBuf> {
    if rel.is_empty() || rel.contains('\\') {
        return None;
    }
    let mut parts = Vec::new();
    for segment in rel.split('/') {
        let mut components = Path::new(segment).components();
        match (components.next(), components.next()) {
            (Some(Component::Normal(part)), None) => parts.push(part),
            _ => return None,
        }
    }
    let root = root.canonicalize().ok()?;
    let mut candidate = root.clone();
    for part in parts {
        candidate.push(part);
    }
    let file = candidate.canonicalize().ok()?;
    (file.starts_with(&root) && file.is_file()).then_some(file)
}
