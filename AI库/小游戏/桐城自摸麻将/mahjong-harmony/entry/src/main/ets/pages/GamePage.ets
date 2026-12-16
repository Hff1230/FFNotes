import { webview } from '@kit.ArkWeb';
import { router, promptAction } from '@kit.ArkUI';

interface GamePageParams {
  serverUrl?: string;
  isHost?: boolean;
  hostDisplay?: string;
}

@Entry
@Component
struct GamePage {
  private webController: webview.WebviewController = new webview.WebviewController();
  @State serverUrl: string = 'http://127.0.0.1:8081';
  @State isHost: boolean = false;
  @State hostDisplay: string = '';

  aboutToAppear(): void {
    const params = router.getParams() as GamePageParams;
    if (params?.serverUrl) this.serverUrl = params.serverUrl;
    if (params?.isHost) this.isHost = params.isHost;
    if (params?.hostDisplay) this.hostDisplay = params.hostDisplay;
  }

  onBackPress(): boolean {
    const msg = this.isHost
      ? '返回主页后本机主机将继续在后台运行（其他玩家不会断线），确认返回？'
      : '确认离开当前牌桌并返回主机列表？';
    promptAction.showDialog({
      title: '返回提示',
      message: msg,
      buttons: [
        { text: '继续游戏', color: '#247a52' },
        { text: '返回', color: '#d9534f' }
      ]
    }).then((res) => {
      if (res.index === 1) router.back();
    }).catch(() => {});
    return true;
  }

  build() {
    Stack({ alignContent: Alignment.Top }) {
      Web({ src: this.serverUrl, controller: this.webController })
        .width('100%')
        .height('100%')
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .mediaPlayGestureAccess(false)
        .mixedMode(MixedMode.All)
        .zoomAccess(false)

      if (this.isHost) {
        Text(`主机运行中 · ${this.hostDisplay || this.serverUrl}`)
          .fontSize(11)
          .fontColor('#f0c96b')
          .backgroundColor('#AA0d261a')
          .padding({ left: 10, right: 10, top: 3, bottom: 3 })
          .borderRadius(999)
          .margin({ top: 4 })
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#0d261a')
  }
}
