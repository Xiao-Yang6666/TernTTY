use super::*;
use crate::store::{Access, Mode};
use tokio::time::timeout;

#[tokio::test]
#[ignore = "仅在获授权的主机 /tmp 创建并清理临时测试目录"]
async fn sftp_round_trip() -> Result<()> {
    let host = std::env::var("SSH_AS_TEST_HOST")?;
    let root = format!("/tmp/ssh-as-{}", uid());
    let dev = Device {
        host: host.clone(),
        name: host,
        root: root.clone(),
        access: Access::Write,
        mode: Mode::Full,
        ..Device::default()
    };
    let mut client = sftp::Sftp::connect(&dev, "").await?;
    client.change("mkdir", &root, "").await?;
    let path = format!("{root}/测试 file.txt");
    let result = async {
        let write = policy::Action::Write {
            path: path.clone(),
            content: "hello".into(),
            overwrite: false,
        };
        client.agent(&write).await?;
        ensure!(client.agent(&write).await.is_err(), "未拦截重名写入");
        let read = policy::Action::Read { path: path.clone() };
        ensure!(
            client.agent(&read).await?["content"] == "hello",
            "内容不一致"
        );
        let value = "你好\n".repeat(5000);
        let overwrite = policy::Action::Write {
            path: path.clone(),
            content: value.clone(),
            overwrite: true,
        };
        client.agent(&overwrite).await?;
        let dir = tempfile::tempdir()?;
        let local = dir.path().join("download.txt");
        client.read(&path, local.to_str(), 0, |_| Ok(())).await?;
        ensure!(std::fs::read_to_string(&local)? == value, "下载内容不一致");
        client
            .write(&path, local.to_str(), "", true, None, |_| Ok(()))
            .await?;
        ensure!(
            client.agent(&read).await?["content"] == value,
            "上传校验失败"
        );
        let rev = sftp::text_revision(&value);
        client
            .write(&path, None, "edited\r\n", true, Some(&rev), |_| Ok(()))
            .await?;
        ensure!(
            client
                .write(&path, None, "stale", true, Some(&rev), |_| Ok(()))
                .await
                .is_err(),
            "未拦截旧版本保存"
        );
        ensure!(
            client.read(&path, None, 256, |_| Ok(())).await?["content"] == "edited\r\n",
            "文件内容异常"
        );
        let tree = dir.path().join("tree");
        std::fs::create_dir(&tree)?;
        std::fs::create_dir(tree.join("nested"))?;
        std::fs::write(tree.join("nested").join("文件.txt"), "data")?;
        let remote = format!("{root}/folder");
        let roundtrip = async {
            folder_copy::transfer(&mut client, &remote, tree.to_str().unwrap(), true, |_| {
                Ok(())
            })
            .await?;
            let dest = dir.path().join("downloaded");
            folder_copy::transfer(&mut client, &remote, dest.to_str().unwrap(), false, |_| {
                Ok(())
            })
            .await?;
            ensure!(
                std::fs::read(dest.join("nested").join("文件.txt"))? == b"data",
                "目录传输失败"
            );
            Ok::<_, anyhow::Error>(())
        }
        .await;
        let _ = client
            .change("delete", &format!("{remote}/nested/文件.txt"), "")
            .await;
        let _ = client
            .change("rmdir", &format!("{remote}/nested"), "")
            .await;
        client.change("rmdir", &remote, "").await?;
        roundtrip?;
        let large = vec![0xa5; 4 * 1024 * 1024 + 731];
        std::fs::write(&local, &large)?;
        client.allow_resume(&dev, "");
        client.interrupt_after = Some(2);
        client
            .write(&path, local.to_str(), "", true, None, |_| Ok(()))
            .await?;
        let duplicate = client.read(&path, local.to_str(), 0, |_| Ok(())).await;
        ensure!(duplicate.is_err(), "覆盖了本机同名文件");
        let out = dir.path().join("中文 测试.bin");
        client.allow_resume(&dev, "");
        client.interrupt_after = Some(2);
        client.read(&path, out.to_str(), 0, |_| Ok(())).await?;
        ensure!(std::fs::read(&out)? == large, "分块校验失败");
        let aborted = dir.path().join("cancel.bin");
        ensure!(
            client
                .read(&path, aborted.to_str(), 0, |_| bail!("已取消传输"))
                .await
                .is_err()
                && !aborted.exists(),
            "取消后留下未完成的文件"
        );
        Ok::<_, anyhow::Error>(())
    }
    .await;
    let cleanup = client.change("delete", &path, "").await;
    let remove_dir = client.change("rmdir", &root, "").await;
    result?;
    cleanup?;
    remove_dir?;
    Ok(())
}
#[tokio::test]
#[ignore = "需要明确授权的 SSH 别名，SSH_AS_TEST_HOST"]
async fn remote_read_only() -> Result<()> {
    let host = std::env::var("SSH_AS_TEST_HOST")?;
    let dev = Device {
        host: host.clone(),
        name: host,
        access: Access::Read,
        mode: Mode::Full,
        ..Device::default()
    };
    let out = ssh::exec(&dev, "", "uname -s").await?;
    ensure!(out["exitCode"] == 0, "命令失败");
    println!("exec ok");
    let mut client = sftp::Sftp::connect(&dev, "").await?;
    let value = client.list(".").await?;
    ensure!(
        value["path"].is_string() && value["entries"].is_array(),
        "无法解析 SFTP"
    );
    println!("SFTP list ok");
    let mut count = 0;
    let resolved = client
        .list_pages(".", |_, page| count += page.len())
        .await?;
    ensure!(value["path"] == resolved, "分批读取路径不一致");
    println!("SFTP progressive list ok ({count} entries)");
    let value = client
        .read("/etc/os-release", None, 65536, |_| Ok(()))
        .await?;
    ensure!(
        value["size"].as_u64().is_some_and(|n| n > 0),
        "文件读取失败"
    );
    println!("SFTP read ok");
    Ok(())
}

#[tokio::test]
#[ignore = "需要明确授权的 SSH 别名，SSH_AS_TEST_HOST"]
async fn terminal_interactive() -> Result<()> {
    let host = std::env::var("SSH_AS_TEST_HOST")?;
    let dev = Device {
        host: host.clone(),
        name: host,
        ..Device::default()
    };
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let output = Channel::new(move |request| {
        if let tauri::ipc::InvokeResponseBody::Raw(data) = request {
            let _ = tx.send(data);
        }
        Ok(())
    });
    let local = dev.host == "local";
    let wsl = dev.host == "@wsl";
    let term = terminal::start(
        if local || wsl {
            None
        } else {
            Some((dev, String::new()))
        },
        wsl,
        if local { "clock" } else { "" },
        [96, 28],
        false,
        output,
        |_| {},
    )?;
    term.resize(100, 34)?;
    let mut data = String::new();
    timeout(Duration::from_secs(35),async{
        let mut interval=tokio::time::interval(Duration::from_secs(3));
        loop{
            tokio::select!{
                _=interval.tick()=>term.write(if local{b"echo \"SSH_AS_$(123+321)\"\r".to_vec()}else{b"echo SSH_AS_$((123+321))\r".to_vec()})?,
                chunk=rx.recv()=>{
                    let chunk=chunk.context("terminal exited")?;
                    data.push_str(&String::from_utf8_lossy(&chunk));
                    if data.contains("SSH_AS_444"){break}
                }
            }
        }
        Ok::<_,anyhow::Error>(())
    }).await??;
    term.write(b"exit\r".to_vec())?;
    Ok(())
}
