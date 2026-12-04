//! Sweep's Windows 11 File Explorer context menu handler.
//!
//! An `IExplorerCommand` that Explorer loads from Sweep's sparse app package (see
//! `AppxManifest.xml`), which is what lets it sit in the top-level menu next to "Open in
//! Terminal" instead of under "Show more options". It runs in a COM surrogate (dllhost), not
//! in Explorer itself. Each item launches `cli/sweep.ts` with Node in a new console window, so
//! all the deciding and deleting stays in the same engine as the Orca plugin.
//!
//! Layout it expects (written by `windows/install.ps1`):
//!   <app>\windows\sweep_menu.dll   this file
//!   <app>\windows\sweep.ico        menu icon
//!   <app>\windows\node-path.txt    absolute path of node.exe
//!   <app>\cli\sweep.ts             the CLI

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicUsize, Ordering};

use windows::Win32::Foundation::*;
use windows::Win32::System::Com::*;
use windows::Win32::System::LibraryLoader::GetModuleFileNameW;
use windows::Win32::System::SystemServices::DLL_PROCESS_ATTACH;
use windows::Win32::System::Threading::*;
use windows::Win32::UI::Shell::*;
use windows::Win32::UI::WindowsAndMessaging::{MB_ICONWARNING, MB_OK, MessageBoxW};
use windows_core::*;

/// Must match the Clsid in AppxManifest.xml.
pub const CLSID_SWEEP: GUID = GUID::from_u128(0xda7b252e_9688_4332_8084_46404eff83c5);

/// More selected folders than this and Sweep does nothing rather than open a wall of windows.
const MAX_FOLDERS: usize = 8;

static DLL_DIR: OnceLock<PathBuf> = OnceLock::new();

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Root,
    Clean,
    Deep,
    Preview,
}

impl Kind {
    fn title(self) -> &'static str {
        match self {
            Kind::Root => "Sweep",
            Kind::Clean => "Clean build output",
            Kind::Deep => "Deep clean (also dependencies)\u{2026}",
            Kind::Preview => "Preview what would be removed",
        }
    }
    fn action(self) -> Option<&'static str> {
        match self {
            Kind::Root => None,
            Kind::Clean => Some("clean"),
            Kind::Deep => Some("deep"),
            Kind::Preview => Some("preview"),
        }
    }
}

fn dll_dir() -> &'static Path {
    DLL_DIR.get().map(PathBuf::as_path).unwrap_or(Path::new("."))
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

fn co_string(s: &str) -> Result<PWSTR> {
    let w = wide(s);
    unsafe { SHStrDupW(PCWSTR(w.as_ptr())) }
}

/// File system paths of the selected items; empty for virtual items (This PC, libraries…).
fn folders(items: Option<&IShellItemArray>) -> Vec<PathBuf> {
    let Some(items) = items else { return Vec::new() };
    let count = unsafe { items.GetCount() }.unwrap_or(0);
    (0..count)
        .filter_map(|i| unsafe {
            let item = items.GetItemAt(i).ok()?;
            let name = item.GetDisplayName(SIGDN_FILESYSPATH).ok()?;
            let path = name.to_string().ok();
            CoTaskMemFree(Some(name.0 as *const c_void));
            path.map(PathBuf::from)
        })
        .filter(|p| p.is_dir())
        .collect()
}

/// Quotes one argument the way CommandLineToArgvW (and Node) parse it back.
fn quote(arg: &str) -> String {
    if !arg.is_empty() && !arg.contains([' ', '\t', '"']) {
        return arg.to_string();
    }
    let mut out = String::from('"');
    let mut slashes = 0;
    for c in arg.chars() {
        match c {
            '\\' => slashes += 1,
            '"' => {
                out.extend(std::iter::repeat_n('\\', slashes * 2 + 1));
                out.push('"');
                slashes = 0;
            }
            _ => {
                out.extend(std::iter::repeat_n('\\', slashes));
                out.push(c);
                slashes = 0;
            }
        }
    }
    out.extend(std::iter::repeat_n('\\', slashes * 2)); // before the closing quote
    out.push('"');
    out
}

fn warn(text: &str) {
    let (t, c) = (wide(text), wide("Sweep"));
    unsafe { MessageBoxW(None, PCWSTR(t.as_ptr()), PCWSTR(c.as_ptr()), MB_OK | MB_ICONWARNING) };
}

/// Opens a console window running `node cli/sweep.ts <action> <folder> --pause`.
fn launch(action: &str, folder: &Path) -> std::result::Result<(), String> {
    let dir = dll_dir();
    let node = std::fs::read_to_string(dir.join("node-path.txt"))
        .map(|s| s.trim().to_string())
        .map_err(|_| "Sweep isn't fully installed (node-path.txt is missing). Run the installer again.".to_string())?;
    if !Path::new(&node).is_file() {
        return Err(format!("Node.js was not found at {node}.\nInstall Node.js 22.18+ and run Sweep's installer again."));
    }
    let cli = dir.parent().unwrap_or(dir).join("cli").join("sweep.ts");
    let line = [
        quote(&node),
        "--no-warnings".into(),
        quote(&cli.to_string_lossy()),
        action.into(),
        quote(&folder.to_string_lossy()),
        "--pause".into(),
    ]
    .join(" ");

    let mut cmd: Vec<u16> = line.encode_utf16().chain(Some(0)).collect();
    let app: Vec<u16> = Path::new(&node).as_os_str().encode_wide().chain(Some(0)).collect();
    let cwd: Vec<u16> = folder.as_os_str().encode_wide().chain(Some(0)).collect();
    let startup = STARTUPINFOW { cb: size_of::<STARTUPINFOW>() as u32, ..Default::default() };
    let mut info = PROCESS_INFORMATION::default();
    unsafe {
        CreateProcessW(
            PCWSTR(app.as_ptr()),
            Some(PWSTR(cmd.as_mut_ptr())),
            None,
            None,
            false,
            CREATE_NEW_CONSOLE | CREATE_UNICODE_ENVIRONMENT,
            None,
            PCWSTR(cwd.as_ptr()),
            &startup,
            &mut info,
        )
        .map_err(|e| format!("Couldn't start Node.js: {e}"))?;
        let _ = CloseHandle(info.hThread);
        let _ = CloseHandle(info.hProcess);
    }
    Ok(())
}

#[implement(IExplorerCommand)]
struct Command(Kind);

impl IExplorerCommand_Impl for Command_Impl {
    fn GetTitle(&self, _items: Ref<IShellItemArray>) -> Result<PWSTR> {
        co_string(self.0.title())
    }

    fn GetIcon(&self, _items: Ref<IShellItemArray>) -> Result<PWSTR> {
        co_string(&dll_dir().join("sweep.ico").to_string_lossy())
    }

    fn GetToolTip(&self, _items: Ref<IShellItemArray>) -> Result<PWSTR> {
        Err(E_NOTIMPL.into())
    }

    fn GetCanonicalName(&self) -> Result<GUID> {
        Ok(match self.0 {
            Kind::Root => CLSID_SWEEP,
            _ => GUID::zeroed(),
        })
    }

    fn GetState(&self, items: Ref<IShellItemArray>, _ok_to_be_slow: BOOL) -> Result<u32> {
        // Only on real folders: hide on This PC, libraries, network locations and the like.
        let n = folders(items.as_ref()).len();
        Ok(if n == 0 || n > MAX_FOLDERS { ECS_HIDDEN.0 as u32 } else { ECS_ENABLED.0 as u32 })
    }

    fn Invoke(&self, items: Ref<IShellItemArray>, _bind: Ref<IBindCtx>) -> Result<()> {
        let Some(action) = self.0.action() else { return Ok(()) };
        for folder in folders(items.as_ref()).into_iter().take(MAX_FOLDERS) {
            if let Err(message) = launch(action, &folder) {
                warn(&message);
                break;
            }
        }
        Ok(())
    }

    fn GetFlags(&self) -> Result<u32> {
        Ok(match self.0 {
            Kind::Root => ECF_HASSUBCOMMANDS.0 as u32,
            Kind::Preview => ECF_SEPARATORBEFORE.0 as u32,
            _ => ECF_DEFAULT.0 as u32,
        })
    }

    fn EnumSubCommands(&self) -> Result<IEnumExplorerCommand> {
        if self.0 != Kind::Root {
            return Err(E_NOTIMPL.into());
        }
        Ok(Commands { items: vec![Kind::Clean, Kind::Deep, Kind::Preview], next: AtomicUsize::new(0) }.into())
    }
}

#[implement(IEnumExplorerCommand)]
struct Commands {
    // Kinds, not interface pointers: implement types must be Send + Sync, COM pointers aren't.
    items: Vec<Kind>,
    next: AtomicUsize,
}

impl IEnumExplorerCommand_Impl for Commands_Impl {
    fn Next(&self, celt: u32, out: *mut Option<IExplorerCommand>, fetched: *mut u32) -> HRESULT {
        let mut n = 0u32;
        while n < celt {
            let i = self.next.fetch_add(1, Ordering::SeqCst);
            let Some(&kind) = self.items.get(i) else {
                self.next.store(self.items.len(), Ordering::SeqCst);
                break;
            };
            let command: IExplorerCommand = Command(kind).into();
            unsafe { out.add(n as usize).write(Some(command)) };
            n += 1;
        }
        if !fetched.is_null() {
            unsafe { fetched.write(n) };
        }
        if n == celt { S_OK } else { S_FALSE }
    }

    fn Skip(&self, celt: u32) -> Result<()> {
        self.next.fetch_add(celt as usize, Ordering::SeqCst);
        Ok(())
    }

    fn Reset(&self) -> Result<()> {
        self.next.store(0, Ordering::SeqCst);
        Ok(())
    }

    fn Clone(&self) -> Result<IEnumExplorerCommand> {
        let next = AtomicUsize::new(self.next.load(Ordering::SeqCst));
        Ok(Commands { items: self.items.clone(), next }.into())
    }
}

#[implement(IClassFactory)]
struct Factory;

impl IClassFactory_Impl for Factory_Impl {
    fn CreateInstance(&self, outer: Ref<IUnknown>, iid: *const GUID, object: *mut *mut c_void) -> Result<()> {
        if !outer.is_null() {
            return Err(CLASS_E_NOAGGREGATION.into());
        }
        let command: IExplorerCommand = Command(Kind::Root).into();
        unsafe { command.query(iid, object).ok() }
    }

    fn LockServer(&self, _lock: BOOL) -> Result<()> {
        Ok(())
    }
}

#[unsafe(no_mangle)]
extern "system" fn DllMain(module: HINSTANCE, reason: u32, _reserved: *mut c_void) -> BOOL {
    if reason == DLL_PROCESS_ATTACH {
        let mut buf = [0u16; 32768];
        let len = unsafe { GetModuleFileNameW(Some(HMODULE(module.0)), &mut buf) } as usize;
        let path = PathBuf::from(String::from_utf16_lossy(&buf[..len]));
        if let Some(dir) = path.parent() {
            let _ = DLL_DIR.set(dir.to_path_buf());
        }
    }
    TRUE
}

#[unsafe(no_mangle)]
extern "system" fn DllGetClassObject(clsid: *const GUID, iid: *const GUID, out: *mut *mut c_void) -> HRESULT {
    if out.is_null() {
        return E_POINTER;
    }
    unsafe { out.write(std::ptr::null_mut()) };
    if unsafe { *clsid } != CLSID_SWEEP {
        return CLASS_E_CLASSNOTAVAILABLE;
    }
    let factory: IClassFactory = Factory.into();
    unsafe { factory.query(iid, out) }
}

#[unsafe(no_mangle)]
extern "system" fn DllCanUnloadNow() -> HRESULT {
    S_FALSE
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_like_commandlinetoargvw() {
        assert_eq!(quote("plain"), "plain");
        assert_eq!(quote(r"C:\Program Files\nodejs\node.exe"), r#""C:\Program Files\nodejs\node.exe""#);
        // The Explorer drive-root trap: a trailing backslash must not escape the closing quote.
        assert_eq!(quote(r"C:\my dir\"), r#""C:\my dir\\""#);
        assert_eq!(quote(r#"a "b""#), r#""a \"b\"""#);
        assert_eq!(quote(""), r#""""#);
    }
}
