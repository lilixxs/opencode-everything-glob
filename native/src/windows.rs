use std::fs::{File, OpenOptions};
use std::io;
use std::mem::{offset_of, size_of};
use std::os::windows::{
    fs::{MetadataExt, OpenOptionsExt},
    io::AsRawHandle,
};
use std::path::Path;
use windows_sys::Win32::{Foundation::ERROR_NO_MORE_FILES, Storage::FileSystem::*};

// Windows 目录查询要求八字节对齐。按批读取文件名和属性，不逐个文件打开句柄。
#[repr(align(8))]
struct Buffer([u16; 8192]);

pub struct Directory {
    pub file: File,
    data: Box<Buffer>,
    next: Option<usize>,
}

pub fn open_directory(path: &Path) -> io::Result<Directory> {
    // 直接枚举所检查的句柄。禁止解析重解析点，遍历期间不共享删除权限。
    let file = OpenOptions::new()
        .access_mode(FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let attrs = file.metadata()?.file_attributes();
    if attrs & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != FILE_ATTRIBUTE_DIRECTORY
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(Directory {
        file,
        data: Box::new(Buffer([0; 8192])),
        next: None,
    })
}

impl Directory {
    pub fn next_entry(&mut self) -> io::Result<Option<(String, bool)>> {
        loop {
            let index = if let Some(i) = self.next.take() {
                i
            } else {
                // SAFETY: 句柄由 self 持有，缓冲区已对齐且长度等于传入字节数，本调用同步完成。
                let ok = unsafe {
                    GetFileInformationByHandleEx(
                        self.file.as_raw_handle(),
                        FileFullDirectoryInfo,
                        self.data.0.as_mut_ptr().cast(),
                        size_of::<Buffer>() as u32,
                    )
                };
                if ok == 0 {
                    let err = io::Error::last_os_error();
                    if err.raw_os_error() == Some(ERROR_NO_MORE_FILES as i32) {
                        return Ok(None);
                    }
                    return Err(err);
                }
                0
            };
            const NAME: usize = offset_of!(FILE_FULL_DIR_INFO, FileName) / 2;
            let record = self
                .data
                .0
                .get(index..)
                .filter(|r| r.len() >= NAME)
                .ok_or(io::ErrorKind::InvalidData)?;
            let field =
                |byte: usize| u32::from(record[byte / 2]) | (u32::from(record[byte / 2 + 1]) << 16);
            let offset = field(offset_of!(FILE_FULL_DIR_INFO, NextEntryOffset)) as usize;
            let bytes = field(offset_of!(FILE_FULL_DIR_INFO, FileNameLength)) as usize;
            let attrs = field(offset_of!(FILE_FULL_DIR_INFO, FileAttributes));
            if bytes % 2 != 0
                || bytes == 0
                || (offset != 0
                    && (offset % 8 != 0
                        || offset / 2 < NAME + bytes / 2
                        || offset / 2 >= record.len()))
            {
                return Err(io::ErrorKind::InvalidData.into());
            }
            if offset != 0 {
                self.next = Some(index + offset / 2);
            }
            if attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                continue;
            }
            let units = record
                .get(NAME..NAME + bytes / 2)
                .ok_or(io::ErrorKind::InvalidData)?;
            if units == [46] || units == [46, 46] {
                continue;
            }
            let name = String::from_utf16(units).map_err(|_| io::ErrorKind::InvalidData)?;
            return Ok(Some((name, attrs & FILE_ATTRIBUTE_DIRECTORY != 0)));
        }
    }
}
