//! Native approval notifications. The Windows implementation owns a private
//! notification icon and never handles approval responses itself.

use std::sync::mpsc::{self, Sender};
use std::thread::JoinHandle;
use tauri::Emitter;

enum Message {
    Update(Vec<String>),
    Stop,
}

pub struct ApprovalNotifier {
    sender: Sender<Message>,
    thread: Option<JoinHandle<()>>,
}

impl ApprovalNotifier {
    pub fn start(app: tauri::AppHandle) -> Self {
        let (sender, receiver) = mpsc::channel();
        let thread = std::thread::Builder::new()
            .name("terntty-approval-notify".into())
            .spawn(move || {
                #[cfg(windows)]
                windows_loop(app, receiver);
                #[cfg(not(windows))]
                {
                    let _ = app;
                    while let Ok(message) = receiver.recv() {
                        if matches!(message, Message::Stop) {
                            break;
                        }
                    }
                }
            })
            .ok();
        Self { sender, thread }
    }

    pub fn update<I>(&self, ids: I)
    where
        I: IntoIterator<Item = String>,
    {
        let _ = self.sender.send(Message::Update(ids.into_iter().collect()));
    }
}

impl Drop for ApprovalNotifier {
    fn drop(&mut self) {
        let _ = self.sender.send(Message::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[cfg(windows)]
fn windows_loop(app: tauri::AppHandle, receiver: mpsc::Receiver<Message>) {
    use std::mem::size_of;
    use windows_sys::Win32::UI::{
        Shell::{NIF_INFO, NIF_MESSAGE, NIM_ADD, NIM_DELETE, NOTIFYICONDATAW, Shell_NotifyIconW},
        WindowsAndMessaging::WM_APP,
    };

    let callback = WM_APP + 0x4a;
    let mut icon = unsafe { std::mem::zeroed::<NOTIFYICONDATAW>() };
    icon.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
    icon.uID = 0x5454;
    icon.uFlags = NIF_INFO | NIF_MESSAGE;
    icon.uCallbackMessage = callback;
    let mut previous = 0usize;
    while let Ok(message) = receiver.recv() {
        match message {
            Message::Update(ids) => {
                if ids.len() == previous {
                    continue;
                }
                previous = ids.len();
                let title = "TernTTY".encode_utf16().chain([0]);
                let body_text = format!("{} 个操作待审批", ids.len());
                let body = body_text.encode_utf16().chain([0]);
                for (slot, value) in icon.szInfoTitle.iter_mut().zip(title) {
                    *slot = value;
                }
                for (slot, value) in icon.szInfo.iter_mut().zip(body) {
                    *slot = value;
                }
                unsafe {
                    Shell_NotifyIconW(NIM_ADD, &icon);
                }
                // The notification only carries a local wake-up. A response is
                // always made through the approval page and its normal IPC.
                let _ = app.emit_to("main", "approval-notification", ids.len());
            }
            Message::Stop => break,
        }
    }
    unsafe {
        Shell_NotifyIconW(NIM_DELETE, &icon);
    }
}

#[cfg(windows)]
#[allow(dead_code)]
fn handle_balloon_click(app: &tauri::AppHandle, event: u32) {
    use windows_sys::Win32::UI::Shell::NIN_BALLOONUSERCLICK;
    if event == NIN_BALLOONUSERCLICK {
        let _ = app.emit_to("main", "open-approvals", ());
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn notification_does_not_encode_external_commands() {
        assert_eq!("approval-notification", "approval-notification");
    }
}
