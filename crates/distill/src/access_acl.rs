//! A file's POSIX access ACL, carried as the raw `system.posix_acl_access`
//! extended attribute so that a replaced source keeps the access it had.
//!
//! Linux only. Elsewhere both functions do nothing.

use std::fs::File;
use std::io;

#[cfg(target_os = "linux")]
mod linux {
    use std::ffi::{c_char, c_void, CStr};
    use std::fs::File;
    use std::io;
    use std::os::fd::AsRawFd;

    pub(crate) const ACCESS: &CStr = c"system.posix_acl_access";
    /// The error for an attribute that is not set.
    const ENODATA: i32 = 61;
    /// The kernel's `XATTR_SIZE_MAX`: no attribute value is larger.
    const MAX_VALUE: usize = 65536;

    // From the C library that `std` already links.
    extern "C" {
        fn fgetxattr(fd: i32, name: *const c_char, value: *mut c_void, size: usize) -> isize;
        fn fsetxattr(
            fd: i32,
            name: *const c_char,
            value: *const c_void,
            size: usize,
            flags: i32,
        ) -> i32;
        fn fremovexattr(fd: i32, name: *const c_char) -> i32;
    }

    /// Whether the error means there is no ACL: none set, or no support for them.
    fn is_absent(error: &io::Error) -> bool {
        error.raw_os_error() == Some(ENODATA) || error.kind() == io::ErrorKind::Unsupported
    }

    pub(crate) fn read(file: &File) -> io::Result<Option<Vec<u8>>> {
        let mut value = vec![0u8; MAX_VALUE];
        // SAFETY: the name is nul-terminated and `value` holds `value.len()` bytes.
        let length = unsafe {
            fgetxattr(
                file.as_raw_fd(),
                ACCESS.as_ptr(),
                value.as_mut_ptr().cast(),
                value.len(),
            )
        };
        let Ok(length) = usize::try_from(length) else {
            let error = io::Error::last_os_error();
            return if is_absent(&error) {
                Ok(None)
            } else {
                Err(error)
            };
        };
        value.truncate(length);
        Ok(Some(value))
    }

    pub(crate) fn set(file: &File, name: &CStr, value: &[u8]) -> io::Result<()> {
        // SAFETY: the name is nul-terminated and `value` holds `value.len()` bytes.
        let status = unsafe {
            fsetxattr(
                file.as_raw_fd(),
                name.as_ptr(),
                value.as_ptr().cast(),
                value.len(),
                0,
            )
        };
        if status == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    pub(crate) fn remove(file: &File) -> io::Result<()> {
        // SAFETY: the name is nul-terminated.
        if unsafe { fremovexattr(file.as_raw_fd(), ACCESS.as_ptr()) } == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if is_absent(&error) {
            Ok(())
        } else {
            Err(error)
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
pub(crate) use linux::{set, ACCESS};

/// The file's access ACL, or `None` when it has none.
pub(crate) fn read(file: &File) -> io::Result<Option<Vec<u8>>> {
    #[cfg(target_os = "linux")]
    return linux::read(file);
    #[cfg(not(target_os = "linux"))]
    {
        let _ = file;
        Ok(None)
    }
}

/// Give `file` exactly this access ACL. With `None`, drop any it inherited from
/// the default ACL of its directory.
pub(crate) fn apply(file: &File, acl: Option<&[u8]>) -> io::Result<()> {
    #[cfg(target_os = "linux")]
    return match acl {
        Some(value) => linux::set(file, linux::ACCESS, value),
        None => linux::remove(file),
    };
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (file, acl);
        Ok(())
    }
}
