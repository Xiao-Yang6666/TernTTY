//! A single foreground stream. All targets and permissions come from the same
//! signed Docker plugin and desktop SSH session used by snapshot requests.
use super::{Request, authorize, binding, load};
use crate::{Hub, IpcResult, Sessions, docker::Operation, err, ssh};
use anyhow::{Context, ensure};
use std::{sync::Mutex, time::Duration};
use tauri::{State, ipc::Channel};
use tokio::{io::AsyncReadExt, sync::oneshot};

#[derive(Default)]
pub struct Live(Mutex<Option<(String, oneshot::Sender<()>)>>);

#[tauri::command]
pub fn stop_follow(live: State<Live>, ticket: String) {
    let mut slot = live.0.lock().unwrap();
    if slot.as_ref().is_some_and(|(id, _)| id == &ticket) {
        slot.take();
    }
}

#[tauri::command]
pub async fn follow_logs(
    window: tauri::WebviewWindow,
    hub: State<'_, Hub>,
    sessions: State<'_, Sessions>,
    live: State<'_, Live>,
    request: Request,
    ticket: String,
    output: Channel<String>,
) -> IpcResult<()> {
    let run=async {
        ensure!(window.label()=="main","仅主窗口支持实时日志");
        uuid::Uuid::parse_str(&ticket)?;
        let session=request.id.as_ref().context("请先连接设备")?;
        let (dev,secret)=sessions.lock().unwrap().get(session).and_then(|s|s.workspace.target.clone()).context("SSH 会话已断开")?;
        let (_,scope)=authorize(&hub.lock().unwrap().db,&request,Some(&dev))?;
        let op=request.docker.as_ref().context("需要容器日志权限")?;
        op.check(&dev.ui_access)?;
        let Operation::Logs{id,tail}=op else {anyhow::bail!("仅支持读取日志")};
        let mut cmd=ssh::command(&dev,&secret,false)?;
        cmd.arg(&dev.host).arg(format!("/usr/bin/docker logs --follow --timestamps --tail {tail} {id} 2>&1")).stderr(std::process::Stdio::null());
        let (cancel,mut cancelled)=oneshot::channel();
        *live.0.lock().unwrap()=Some((ticket.clone(),cancel));
        let _=hub.lock().unwrap().db.log(&dev.name,"Docker 实时日志",&format!("开始 · {}",&id[..12]));
        let mut child=ssh::spawn(cmd)?;
        let mut stdout=child.stdout.take().context("缺少日志输出")?;
        let mut buf=[0;16384];
        let mut pending=Vec::new();
        let mut flush=tokio::time::interval(Duration::from_millis(150));
        let fingerprint=binding(&dev);
        let mut check=tokio::time::interval(Duration::from_millis(500));
        loop {
            tokio::select!{
                biased;
                _=&mut cancelled=>return Ok(()),
                _=check.tick()=>{
                    ensure!(sessions.lock().unwrap().contains_key(session),"SSH 会话已断开");
                    let db=&hub.lock().unwrap().db;
                    let item=load(db,&request.plugin)?.context("插件已卸载")?;
                    ensure!(item.enabled && item.revision==request.revision && item.scopes.get(&scope)==Some(&fingerprint) && binding(&db.device(&scope)?.0)==fingerprint,"授权或设备已更改");
                }
                _=flush.tick()=>{
                    if let Some(i)=pending.iter().rposition(|b|*b==b'\n'){
                        output.send(String::from_utf8_lossy(&pending[..=i]).into_owned())?;
                        pending.drain(..=i);
                    }
                }
                n=stdout.read(&mut buf),if pending.len()<262144=>{
                    let n=n?;
                    if n==0{
                        if !pending.is_empty(){output.send(String::from_utf8_lossy(&pending).into_owned())?;}
                        ensure!(child.wait().await?.success(),"日志流已中断，请检查容器和连接");
                        return Ok(());
                    }
                    pending.extend_from_slice(&buf[..n]);
                    ensure!(pending.len()<262144||pending.contains(&b'\n'),"单行日志超过 256 KiB，跟随已停止");
                }
            }
        }
    }.await;
    let mut slot = live.0.lock().unwrap();
    if slot.as_ref().is_some_and(|(id, _)| id == &ticket) {
        slot.take();
    }
    run.map_err(err)
}
