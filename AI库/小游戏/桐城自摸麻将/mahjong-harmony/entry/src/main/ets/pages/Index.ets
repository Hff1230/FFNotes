import { router, promptAction } from '@kit.ArkUI';
import { common } from '@kit.AbilityKit';
import { DiscoveredHost, LanDiscovery } from '../common/LanDiscovery';
import { MahjongHostServer } from '../server/MahjongHostServer';

@Entry
@Component
struct Index {
  @State discoveredHosts: DiscoveredHost[] = [];
  @State scanning: boolean = false;
  @State hostRunning: boolean = false;
  @State hostUrl: string = '';
  @State manualIp: string = '192.168.1.100';
  @State manualPort: string = '8081';

  aboutToAppear(): void {
    this.syncHostStatus();
    this.scanHosts();
  }

  onPageShow(): void {
    this.syncHostStatus();
  }

  private syncHostStatus(): void {
    const srv = MahjongHostServer.getInstance();
    this.hostRunning = srv.isRunning();
    this.hostUrl = this.hostRunning ? srv.getHostUrl() : '';
  }

  private async scanHosts(): Promise<void> {
    this.scanning = true;
    this.discoveredHosts = await LanDiscovery.scanLanHosts(1600);
    this.scanning = false;
  }

  private async smartAutoJoinOrHost(): Promise<void> {
    if (this.hostRunning) {
      this.openGame(`http://127.0.0.1:${MahjongHostServer.DEFAULT_PORT}`, true, this.hostUrl);
      return;
    }
    this.scanning = true;
    const hosts = await LanDiscovery.scanLanHosts(1500);
    this.discoveredHosts = hosts;
    this.scanning = false;
    if (hosts.length > 0) {
      const target = hosts[0];
      promptAction.showToast({ message: `已自动发现主机：${target.hostName}，正在加入...` });
      this.openGame(`http://${target.ip}:${target.port}`, false, target.hostName);
    } else {
      promptAction.showToast({ message: '局域网暂无主机，本机自动开启主机模式' });
      await this.startLocalHostAndEnter();
    }
  }

  private onClickStartHost(): void {
    if (this.hostRunning) {
      this.openGame(`http://127.0.0.1:${MahjongHostServer.DEFAULT_PORT}`, true, this.hostUrl);
      return;
    }

    // 防双主机冲突检查：局域网已发现其他主机时提示优先加入
    if (this.discoveredHosts.length > 0) {
      const first = this.discoveredHosts[0];
      const existingUrl = `http://${first.ip}:${first.port}`;
      promptAction.showDialog({
        title: '局域网已存在主机',
        message: `已发现 ${first.hostName}（${existingUrl}）。建议直接加入以避免房间分裂，仍要在本机另开主机吗？`,
        buttons: [
          { text: '直接加入已有主机', color: '#247a52' },
          { text: '仍开启本机主机', color: '#f0c96b' },
          { text: '取消', color: '#999999' }
        ]
      }).then((res) => {
        if (res.index === 0) {
          this.openGame(existingUrl, false, first.hostName);
        } else if (res.index === 1) {
          this.startLocalHostAndEnter();
        }
      }).catch(() => {});
      return;
    }

    this.startLocalHostAndEnter();
  }

  private async startLocalHostAndEnter(): Promise<void> {
    const ctx = AppStorage.get<common.UIAbilityContext>('abilityContext');
    if (!ctx) return;
    try {
      await MahjongHostServer.getInstance().start(ctx, MahjongHostServer.DEFAULT_PORT);
      this.syncHostStatus();
      promptAction.showToast({ message: `本机主机已启动：${this.hostUrl}` });
      this.openGame(`http://127.0.0.1:${MahjongHostServer.DEFAULT_PORT}`, true, this.hostUrl);
    } catch (err) {
      promptAction.showToast({ message: `启动主机失败: ${JSON.stringify(err)}` });
    }
  }

  private stopLocalHost(): void {
    MahjongHostServer.getInstance().stop();
    this.syncHostStatus();
    promptAction.showToast({ message: '本机主机已停止' });
  }

  private openGame(url: string, isHost: boolean, hostDisplay: string): void {
    router.pushUrl({
      url: 'pages/GamePage',
      params: { serverUrl: url, isHost, hostDisplay }
    });
  }

  build() {
    Scroll() {
      Column({ space: 16 }) {
        Text('🀄 桐城自摸麻将')
          .fontSize(28)
          .fontWeight(FontWeight.Bold)
          .fontColor('#f0c96b')
          .margin({ top: 12 })

        Text('纯手机局域网 / 热点联机 · 无需电脑 · 鸿蒙安卓互通')
          .fontSize(13)
          .fontColor('#b8d9c5')

        // 一键智能联机（脱离PC：自动找主机 / 无主机自动当主机）
        Button(this.scanning ? '正在搜索局域网主机...' : '🎮 智能联机（自动加入或开启本机主机）')
          .width('100%')
          .height(50)
          .fontSize(16)
          .fontWeight(FontWeight.Bold)
          .fontColor('#1b1200')
          .backgroundColor('#d49b24')
          .borderRadius(12)
          .enabled(!this.scanning)
          .onClick(() => this.smartAutoJoinOrHost())

        // 1. 局域网主机自动发现
        Column({ space: 10 }) {
          Row() {
            Text('📡 局域网可用主机')
              .fontSize(15)
              .fontWeight(FontWeight.Bold)
              .fontColor('#f0c96b')
              .layoutWeight(1)
            Button(this.scanning ? '扫描中...' : '刷新扫描')
              .height(32)
              .fontSize(12)
              .backgroundColor('#255c40')
              .enabled(!this.scanning)
              .onClick(() => this.scanHosts())
          }.width('100%')

          if (this.discoveredHosts.length === 0) {
            Text(this.scanning ? '正在扫描局域网（电脑 / 安卓 / 鸿蒙）...' : '未发现局域网主机，可开启本机主机或手动输入 IP。')
              .fontSize(13)
              .fontColor('#9dc2ad')
              .width('100%')
          } else {
            ForEach(this.discoveredHosts, (host: DiscoveredHost) => {
              Button() {
                Column({ space: 4 }) {
                  Text(`🎮 ${host.hostName}`)
                    .fontSize(15)
                    .fontWeight(FontWeight.Bold)
                    .fontColor('#ffffff')
                  Text(`http://${host.ip}:${host.port} · 在线 ${host.playerCount} 人`)
                    .fontSize(12)
                    .fontColor('#c8ebd6')
                }.alignItems(HorizontalAlign.Start).width('100%')
              }
              .width('100%')
              .padding(12)
              .backgroundColor('#1f5439')
              .borderRadius(10)
              .onClick(() => this.openGame(`http://${host.ip}:${host.port}`, false, host.hostName))
            }, (h: DiscoveredHost) => `${h.ip}:${h.port}`)
          }
        }
        .width('100%')
        .padding(14)
        .backgroundColor('#153827')
        .borderRadius(12)

        // 2. 本机主机模式
        Column({ space: 10 }) {
          Text('🏠 本机主机模式')
            .fontSize(15)
            .fontWeight(FontWeight.Bold)
            .fontColor('#f0c96b')
            .width('100%')

          if (this.hostRunning) {
            Text(`主机运行中！其他设备打开：\n${this.hostUrl}`)
              .fontSize(13)
              .fontColor('#90ee90')
              .width('100%')
          }

          Button(this.hostRunning ? '进入本机牌桌（主机运行中）' : '作为主机启动并进入游戏')
            .width('100%')
            .height(46)
            .fontSize(16)
            .backgroundColor('#247a52')
            .onClick(() => this.onClickStartHost())

          if (this.hostRunning) {
            Button('停止本机主机')
              .width('100%')
              .height(40)
              .fontSize(14)
              .backgroundColor('#8b2c2c')
              .onClick(() => this.stopLocalHost())
          }
        }
        .width('100%')
        .padding(14)
        .backgroundColor('#153827')
        .borderRadius(12)

        // 3. 手动输入 IP 加入
        Column({ space: 10 }) {
          Text('🔗 手动输入主机 IP 加入')
            .fontSize(15)
            .fontWeight(FontWeight.Bold)
            .fontColor('#f0c96b')
            .width('100%')

          Row({ space: 8 }) {
            TextInput({ text: this.manualIp, placeholder: '主机IP (如 192.168.1.100)' })
              .layoutWeight(2)
              .fontColor('#ffffff')
              .placeholderColor('#88a898')
              .backgroundColor('#0d261a')
              .onChange((val: string) => { this.manualIp = val.trim(); })
            TextInput({ text: this.manualPort, placeholder: '8081' })
              .layoutWeight(1)
              .fontColor('#ffffff')
              .backgroundColor('#0d261a')
              .onChange((val: string) => { this.manualPort = val.trim(); })
          }.width('100%')

          Button('连接进入游戏')
            .width('100%')
            .height(44)
            .fontSize(15)
            .backgroundColor('#2e5240')
            .onClick(() => {
              if (!this.manualIp) {
                promptAction.showToast({ message: '请输入主机 IP' });
                return;
              }
              const port = this.manualPort || '8081';
              this.openGame(`http://${this.manualIp}:${port}`, false, `${this.manualIp}:${port}`);
            })
        }
        .width('100%')
        .padding(14)
        .backgroundColor('#153827')
        .borderRadius(12)
      }
      .padding(20)
      .width('100%')
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#0d261a')
  }
}
