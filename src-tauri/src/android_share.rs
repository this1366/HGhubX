//! Android 原生桥接：外播 / 系统分享 / 导出公共下载目录。
//! Kotlin 实现见 `src-tauri/android/HgShareBridge.kt`（由 patch-android-splash.mjs 注入）。

use crate::i18n_err;
use jni::objects::{GlobalRef, JObject, JValueGen};
use jni::{JNIEnv, JavaVM};
use std::sync::OnceLock;

static BRIDGE: OnceLock<(JavaVM, GlobalRef)> = OnceLock::new();

#[no_mangle]
pub extern "system" fn Java_com_hghubx_app_HgShareBridge_nativeRegister(
    env: JNIEnv<'_>,
    bridge: JObject<'_>,
) {
    if let (Ok(vm), Ok(reference)) = (env.get_java_vm(), env.new_global_ref(bridge)) {
        let _ = BRIDGE.set((vm, reference));
    }
}

fn call_bridge(mode: &str, path: &str, mime: &str, title: &str) -> Result<String, String> {
    let (vm, _bridge) = BRIDGE
        .get()
        .ok_or_else(|| i18n_err::key("offline.androidBridgeUnavailable"))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|_| i18n_err::key("offline.androidBridgeUnavailable"))?;
    let a_mode = env.new_string(mode).map_err(|_| i18n_err::key("offline.shareFailed"))?;
    let a_path = env.new_string(path).map_err(|_| i18n_err::key("offline.shareFailed"))?;
    let a_mime = env.new_string(mime).map_err(|_| i18n_err::key("offline.shareFailed"))?;
    let a_title = env.new_string(title).map_err(|_| i18n_err::key("offline.shareFailed"))?;
    let args = [
        JValueGen::Object(a_mode.as_ref()),
        JValueGen::Object(a_path.as_ref()),
        JValueGen::Object(a_mime.as_ref()),
        JValueGen::Object(a_title.as_ref()),
    ];
    let result = env
        .call_static_method(
            "com/hghubx/app/HgShareBridge",
            "openOrShare",
            "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
            &args,
        )
        .map_err(|_| i18n_err::key("offline.shareFailed"))?;
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_clear();
        return Err(i18n_err::key("offline.shareFailed"));
    }
    let jni::objects::JValueGen::Object(obj) = result else {
        return Err(i18n_err::key("offline.shareFailed"));
    };
    let s: String = env
        .get_string((&obj).into())
        .map_err(|_| i18n_err::key("offline.shareFailed"))?
        .into();
    if s.is_empty() {
        Err(i18n_err::key("offline.shareFailed"))
    } else {
        Ok(s)
    }
}

pub(crate) fn open_external(path: &str, mime: &str, title: &str) -> Result<(), String> {
    call_bridge("play", path, mime, title).map(|_| ())
}

pub(crate) fn share_file(path: &str, mime: &str, title: &str) -> Result<(), String> {
    call_bridge("share", path, mime, title).map(|_| ())
}
