use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

fn is_reparse_point(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

pub(crate) fn check_file(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && !is_reparse_point(&meta) => Ok(()),
        Ok(_) => Err(format!("运行文件必须是普通文件：{}", path.display())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("无法检查运行文件 {}：{error}", path.display())),
    }
}

pub(crate) fn check_directory(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() && !is_reparse_point(&meta) => Ok(true),
        Ok(_) => Err(format!("运行目录不能使用链接或重解析点：{}", path.display())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("无法检查目录 {}：{error}", path.display())),
    }
}

pub(crate) fn ensure_directory(root: &Path, relative: &Path) -> Result<PathBuf, String> {
    let mut path = root.to_path_buf();
    for part in relative.components() {
        let Component::Normal(part) = part else {
            return Err(format!("目录必须位于工作区内：{}", relative.display()));
        };
        path.push(part);
        if let Err(error) = fs::create_dir(&path) {
            if error.kind() != io::ErrorKind::AlreadyExists {
                return Err(format!("无法创建目录 {}：{error}", path.display()));
            }
        }
        if !check_directory(&path)? {
            return Err(format!("运行目录已被移除：{}", path.display()));
        }
    }
    Ok(path)
}

#[cfg(windows)]
pub(crate) fn canonical_directory(path: &Path) -> Result<PathBuf, String> {
    let canonical = fs::canonicalize(path)
        .map_err(|error| format!("无法解析工作目录 {}：{error}", path.display()))?;
    if !canonical.is_dir() {
        return Err(format!("工作目录不是文件夹：{}", canonical.display()));
    }
    // OMP and shell tools expect conventional Windows paths in environment values.
    let text = canonical.to_str().ok_or_else(|| "工作目录包含无效字符".to_string())?;
    if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
        return Ok(format!(r"\\{unc}").into());
    }
    Ok(text.strip_prefix(r"\\?\").unwrap_or(text).into())
}
