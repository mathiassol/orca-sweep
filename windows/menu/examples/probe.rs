//! Loads sweep_menu.dll the way COM does and walks its menu, without Explorer.
//!   cargo run --release --example probe -- <dll|com> <folder> [invoke]   (com: via the registered package)
//! With `invoke`, it also runs Clean on the folder (opens a console window).
//! `cargo run --example probe -- menu <folder>` instead lists the folder's real shell context
//! menu, which shows whether Explorer picked up the packaged handler.
use std::ffi::c_void;
use windows::Win32::Foundation::*;
use windows::Win32::System::Com::*;
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows::Win32::UI::Shell::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows_core::*;

type GetClassObject = unsafe extern "system" fn(*const GUID, *const GUID, *mut *mut c_void) -> HRESULT;
const CLSID: GUID = GUID::from_u128(0xda7b252e_9688_4332_8084_46404eff83c5);

fn text(p: PWSTR) -> String {
    let s = unsafe { p.to_string() }.unwrap_or_default();
    unsafe { CoTaskMemFree(Some(p.0 as *const c_void)) };
    s
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()? };
    let folder = HSTRING::from(args[1].as_str());
    let item: IShellItem = unsafe { SHCreateItemFromParsingName(&folder, None)? };

    if args[0] == "menu" {
        let menu: IContextMenu = unsafe { item.BindToHandler(None, &BHID_SFUIObject)? };
        let popup = unsafe { CreatePopupMenu()? };
        unsafe { menu.QueryContextMenu(popup, 0, 1, 0x7fff, CMF_NORMAL).ok()? };
        for i in 0..unsafe { GetMenuItemCount(Some(popup)) } {
            let mut buf = [0u16; 256];
            let n = unsafe { GetMenuStringW(popup, i as u32, Some(&mut buf), MF_BYPOSITION) };
            if n > 0 {
                println!("  {}", String::from_utf16_lossy(&buf[..n as usize]));
            }
        }
        return Ok(());
    }

    let root: IExplorerCommand = if args[0] == "com" {
        // Through the registered package, as Explorer does: COM finds the class in the packaged
        // catalog and starts the surrogate (dllhost) that loads the DLL from the package.
        unsafe { CoCreateInstance(&CLSID, None, CLSCTX_LOCAL_SERVER)? }
    } else {
        let dll = HSTRING::from(args[0].as_str());
        let module = unsafe { LoadLibraryW(&dll)? };
        let proc = unsafe { GetProcAddress(module, s!("DllGetClassObject")) }.expect("DllGetClassObject export");
        let get: GetClassObject = unsafe { std::mem::transmute(proc) };
        let mut raw = std::ptr::null_mut();
        unsafe { get(&CLSID, &IClassFactory::IID, &mut raw).ok()? };
        let factory = unsafe { IClassFactory::from_raw(raw) };
        unsafe { factory.CreateInstance(None)? }
    };

    let items: IShellItemArray = unsafe { SHCreateShellItemArrayFromShellItem(&item)? };
    println!("root: {:?} flags={} state={} icon={}", text(unsafe { root.GetTitle(&items)? }),
        unsafe { root.GetFlags()? }, unsafe { root.GetState(&items, true)? }, text(unsafe { root.GetIcon(&items)? }));

    let subs = unsafe { root.EnumSubCommands()? };
    let mut preview = None;
    loop {
        let mut out = [None];
        let mut got = 0;
        if unsafe { subs.Next(&mut out, Some(&mut got)) } != S_OK || got == 0 { break }
        let cmd = out[0].take().unwrap();
        let title = text(unsafe { cmd.GetTitle(&items)? });
        println!("  sub: {title:?} flags={} state={}", unsafe { cmd.GetFlags()? }, unsafe { cmd.GetState(&items, true)? });
        if title.starts_with("Clean") { preview = Some(cmd) }
    }

    // State on a non-folder (a file) should be hidden (ECS_HIDDEN = 2).
    let exe = HSTRING::from(std::env::current_exe().unwrap().to_string_lossy().as_ref());
    let file: IShellItem = unsafe { SHCreateItemFromParsingName(&exe, None)? };
    let file_items: IShellItemArray = unsafe { SHCreateShellItemArrayFromShellItem(&file)? };
    println!("state on a file: {}", unsafe { root.GetState(&file_items, true)? });

    if args.get(2).map(String::as_str) == Some("invoke") {
        unsafe { preview.unwrap().Invoke(&items, None)? };
        println!("invoked Clean");
    }
    Ok(())
}
