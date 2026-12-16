//! Host ABI v1. A fresh module gets one request and returns one view.
pub use serde_json::{Value, json};
/// Export an analysis function with no imports. The host drops the instance after one call.
#[macro_export]
macro_rules! plugin {
    ($analyze:path) => {
        #[unsafe(no_mangle)]
        pub extern "C" fn tern_alloc(len: u32) -> u32 {
            let bytes = vec![0u8; len as usize].into_boxed_slice();
            Box::into_raw(bytes) as *mut u8 as u32
        }
        /// # Safety
        /// ptr and len must refer to the buffer just returned by tern_alloc.
        #[unsafe(no_mangle)]
        pub unsafe extern "C" fn tern_run(ptr: u32, len: u32) -> u64 {
            let bytes = unsafe { std::slice::from_raw_parts(ptr as *const u8, len as usize) };
            let input: $crate::Value = serde_json::from_slice(bytes).expect("invalid input");
            let output = serde_json::to_vec(&$analyze(&input))
                .expect("invalid output")
                .into_boxed_slice();
            let size = output.len() as u64;
            let addr = Box::into_raw(output) as *mut u8 as u32;
            (u64::from(addr) << 32) | size
        }
    };
}
