# ffmpeg-media-mcp

讓 AI 助理透過 [MCP](https://modelcontextprotocol.io) 安全地檢查和剪輯影音檔的 FFmpeg server。

- **22 個有型別的工具**：轉檔、剪輯、合併、壓縮、字幕、混音、響度正規化、GIF、內容分析等。
- **AI 看得到畫面**：`view_frames` 直接回傳影格圖片，方便確認剪輯結果。
- **長任務不會卡住**：超過等待時間就轉到背景，可查進度，也可取消。
- **預設安全**：不開放 shell 或任意 FFmpeg 參數，只能存取指定的目錄，不會更動原始檔。
- **兩種連線方式**：本機用 stdio，遠端用 Streamable HTTP。支援 MCP 2026-07-28，也相容 2025 年版的客戶端。

## 需求

- Node.js 22.18 以上
- FFmpeg 和 ffprobe 6.1 以上。已在 8.1 實測，CI 設定為測試 Ubuntu 24.04 和 Docker 映像（Debian 13）內的版本

`add_text` 需要 `drawtext` filter，`add_subtitles` 的 `burn` 模式需要 `subtitles` filter。有些 FFmpeg 沒有這兩項，包括部分 Homebrew 版本。缺少時，這兩個功能會回報 `UNSUPPORTED`，其他功能不受影響。自行建置的 Docker 映像會安裝 Debian 的 FFmpeg 和中日韓字型，並在 CI 中檢查這兩個 filter。映像的預設字型是 Noto Sans CJK TC。`add_text` 只會使用一個字型，所以阿拉伯文、希伯來文等這個字型不支援的文字，要用 `font_path` 指定字型。

## 快速開始

目前只提供原始碼，沒有 npm 套件，也沒有現成的 Docker 映像。在自己的電腦上使用不需要 Docker。請先下載原始碼並建置：

```bash
git clone https://github.com/irons163/FFmpeg-mcp.git
```

```bash
cd FFmpeg-mcp && npm ci && npm run build
```

檢查設定和 FFmpeg：

```bash
node dist/index.js --check /absolute/path/to/media
```

### Claude Code

```bash
claude mcp add ffmpeg -- node /absolute/path/to/FFmpeg-mcp/dist/index.js /absolute/path/to/media
```

### Claude Desktop、Cursor 等使用 JSON 設定的客戶端

```json
{
  "mcpServers": {
    "ffmpeg": {
      "command": "node",
      "args": ["/absolute/path/to/FFmpeg-mcp/dist/index.js", "/absolute/path/to/media"]
    }
  }
}
```

如果客戶端找不到 `node` 或 `ffmpeg`，`command` 請改用 node 的絕對路徑，並在 `env` 設定 `FFMPEG_PATH` 和 `FFPROBE_PATH`。macOS 的桌面程式常有這個問題。

要用 Docker 自行建置映像或遠端部署，請看[部署指南](docs/DEPLOYMENT.md)。

## 工具

| 分類 | 工具 | 用途 |
| --- | --- | --- |
| 檢查 | `get_capabilities` | 可用目錄、限制、編碼器和 filter |
| | `list_files` | 列出目錄內容 |
| | `probe_media` | 格式、長度、解析度和各條串流 |
| | `view_frames` | 直接回傳最多 6 張影格圖片 |
| | `analyze_media` | 找出靜音、黑畫面和場景切換，或測量響度 |
| 影片 | `convert_media` | 轉換容器或編碼（H.264、H.265、VP9、AV1） |
| | `trim_media` | 剪出一段，可精確剪輯或不重新編碼快速剪輯 |
| | `transform_video` | 裁切、旋轉、翻轉、縮放、變速、改影格率 |
| | `compress_to_size` | 壓縮到指定大小以內 |
| | `create_gif` | 製作 GIF |
| 圖片 | `extract_frame` | 把一個影格存成 JPEG 或 PNG |
| | `create_contact_sheet` | 製作影格縮圖總覽 |
| 音訊 | `extract_audio` | 擷取音訊或轉換音訊格式 |
| | `adjust_audio` | 響度正規化（EBU R128）、音量、淡入淡出 |
| | `add_audio` | 加入配樂或旁白 |
| 合成 | `concat_media` | 合併不同規格的檔案，可加交叉淡化 |
| | `overlay_media` | 加上浮水印或子母畫面 |
| | `add_text` | 加上文字 |
| | `add_subtitles` | 加入可開關的字幕，或把字幕燒進畫面 |
| 任務 | `job_status`、`list_jobs`、`cancel_job` | 查詢、列出和取消任務 |

輸出格式：

- 影片：`mp4`、`mov`、`mkv`、`webm`
- 音訊：`mp3`、`m4a`、`wav`、`flac`、`opus`、`ogg`
- 圖片：`jpg`、`png`、`gif`

### 任務怎麼運作

1. 編輯工具和 `analyze_media` 會建立任務，並等待結果。預設等 20 秒，可用 `wait_seconds` 調整。
2. 時間內做完，就直接回傳結果。做不完則回傳 `queued` 或 `running` 狀態和 `job_id`，任務在背景繼續。
3. 用 `job_status` 等待任務完成。

等待期間如果客戶端取消請求或斷線，任務也會取消，因為客戶端還沒拿到 `job_id`。任務紀錄只存在記憶體中，server 重新啟動後就會消失，執行中的任務也會取消。

## 設定

命令列選項優先於環境變數，完整清單請執行 `--help`。多個目錄在 macOS 和 Linux 用 `:` 分隔，其他清單用 `,` 分隔。

| 環境變數 | 預設值 | 說明 |
| --- | --- | --- |
| `FFMPEG_MCP_ALLOWED_DIRS` | 必填 | 可讀寫的目錄，也可以改用命令列引數。相對路徑以第一個目錄為準 |
| `FFMPEG_MCP_READ_ONLY_DIRS` | 無 | 唯讀目錄。可以放在可讀寫的目錄裡面，用來保護原始檔 |
| `FFMPEG_MCP_ALLOW_OVERWRITE` | `false` | 是否允許工具覆寫既有檔案。不論設定為何，都不能覆寫該次的輸入檔 |
| `FFMPEG_PATH`、`FFPROBE_PATH` | `ffmpeg`、`ffprobe` | 執行檔路徑 |
| `FFMPEG_MCP_MAX_CONCURRENT_JOBS` | `2`（單核心為 `1`） | 同時執行的任務數 |
| `FFMPEG_MCP_MAX_QUEUED_JOBS` | `20` | 排隊的任務上限 |
| `FFMPEG_MCP_JOB_TIMEOUT_SECONDS` | `3600` | 單一任務的時間上限 |
| `FFMPEG_MCP_JOB_RETENTION_SECONDS` | `3600` | 任務結束後，紀錄保留多久（最多 500 筆） |
| `FFMPEG_MCP_SYNC_WAIT_SECONDS` | `20` | `wait_seconds` 的預設值，應小於客戶端的逾時時間 |
| `FFMPEG_MCP_MAX_INPUT_BYTES` | 20 GiB | 單一輸入檔的大小上限 |
| `FFMPEG_MCP_MAX_OUTPUT_BYTES` | 10 GiB | 單一輸出檔的大小上限 |
| `FFMPEG_MCP_MIN_FREE_BYTES` | 512 MiB | 輸出磁碟的可用空間低於這個值時，停止寫入 |
| `FFMPEG_MCP_THREADS` | `0`（自動） | 編碼器和 filter 的執行緒數，不包括解碼。要限制總 CPU 用量，請用容器設定 |
| `FFMPEG_MCP_LOG_LEVEL` | `info` | `debug`、`info`、`warn`、`error`。日誌以 JSON 格式寫到 stderr |

只用於 HTTP：

| 環境變數 | 預設值 | 說明 |
| --- | --- | --- |
| `FFMPEG_MCP_TRANSPORT` | `stdio` | 設為 `http` 以使用 HTTP |
| `FFMPEG_MCP_HOST`、`FFMPEG_MCP_PORT` | `127.0.0.1`、`3000` | 監聽位址 |
| `FFMPEG_MCP_AUTH_TOKENS` | 無 | Bearer token，每個至少 32 字元。可設定多個，方便輪替 |
| `FFMPEG_MCP_AUTH_TOKENS_FILE` | 無 | 從檔案讀取 token，一行一個。建議使用這種方式 |
| `FFMPEG_MCP_ALLOWED_HOSTS` | 本機名稱 | 可接受的 `Host` 主機名稱，不含通訊協定和連接埠 |
| `FFMPEG_MCP_ALLOWED_ORIGINS` | 同 `ALLOWED_HOSTS` | 可接受的瀏覽器 `Origin` 主機名稱 |

監聽本機以外的位址時，必須設定 token 和 `FFMPEG_MCP_ALLOWED_HOSTS`，否則 server 不會啟動。

## 錯誤

工具遇到錯誤時會回傳 `isError: true` 和錯誤代碼。

| 代碼 | 意思 |
| --- | --- |
| `INVALID_ARGUMENT` | 參數有誤，或不適用於這個檔案 |
| `ACCESS_DENIED` | 路徑不在允許範圍內、目錄唯讀，或不允許覆寫 |
| `NOT_FOUND` | 找不到檔案或任務 |
| `ALREADY_EXISTS` | 輸出檔已存在，或有其他任務正在寫入 |
| `LIMIT_EXCEEDED` | 超過檔案大小、畫面尺寸或磁碟空間限制 |
| `UNSUPPORTED` | 這個 FFmpeg 缺少需要的編碼器或 filter |
| `FFMPEG_FAILED` | FFmpeg 或 ffprobe 執行失敗，訊息會附上最後幾行輸出 |
| `TIMEOUT`、`CANCELLED` | 任務逾時或已取消 |
| `QUEUE_FULL`、`SHUTTING_DOWN` | 伺服器忙碌或正在關閉，請稍後再試 |
| `INTERNAL` | 未預期的錯誤，詳細內容在伺服器日誌裡 |

## 已知限制

- 不支援網址、串流，以及 HLS、DASH 等播放清單。這是刻意的安全設計。
- 不提供上傳或下載。使用 HTTP 時，檔案要先放進伺服器的媒體目錄。
- 重新編碼的影片一律是 8-bit，HDR 不會做色調對應（tone mapping），顏色可能會變。
- 多數編輯工具不保留原有字幕，`add_audio`、`adjust_audio`、`concat_media` 和 `compress_to_size` 只保留一條音軌。細節請看各工具的說明。
- 編碼使用 CPU，不使用硬體加速。
- 任務狀態存在單一程序的記憶體中，所以只能執行一個執行個體。

## 開發

```bash
npm run check
```

這會依序檢查型別、建置並執行測試。測試會用真正的 MCP client 連上 server，並用本機的 FFmpeg 處理自動產生的影音檔。

FFmpeg 缺少 `drawtext` 或 `subtitles` 時，相關測試會跳過。設定 `REQUIRE_FULL_FFMPEG=1` 後，這些測試改為失敗，CI 就是這樣設定的。有 Docker 時，可以直接用映像裡的 FFmpeg 跑完整測試：

```bash
docker build --target test .
```

## 授權

本專案採用 [MIT](LICENSE) 授權，原始碼和 npm 套件都不包含 FFmpeg。自行建置的 Docker 映像會包含 Debian 的 FFmpeg，以及 x264、x265 等元件，各有自己的授權（包括 GPL）。散布映像前，請確認你符合這些授權和相關編碼專利的要求。

安全設計請看 [SECURITY.md](SECURITY.md)。
