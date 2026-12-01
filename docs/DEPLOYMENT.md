# 部署指南

建議的架構：

```
MCP 客戶端 ──HTTPS──> 反向代理 ──HTTP（僅限本機）──> ffmpeg-mcp 容器 ──> /media
```

server 本身不處理 TLS，對外服務時一定要放在 HTTPS 反向代理後面。

**所有 token 的權限都相同。** 持有任何一個 token，都能存取整個媒體目錄，也能查看和取消所有任務。互不信任的使用者，請各自部署一套，並使用不同的媒體目錄。

## 1. 準備設定

```bash
cp .env.example .env && mkdir -p media secrets
```

```bash
(umask 077 && openssl rand -hex 32 > secrets/auth_tokens)
```

在 `.env` 把 `FFMPEG_MCP_ALLOWED_HOSTS` 改成你的網域，例如 `media.example.com`。

容器使用 UID 1000 執行，要能讀寫媒體目錄，也要能讀取 token 檔。在 Linux 上，如果你的 UID 不是 1000：

```bash
sudo chown -R 1000:1000 media secrets
```

如果 `.env` 指定了其他媒體目錄，請把指令裡的 `media` 換成那個目錄。`chown -R` 會更改裡面所有檔案的擁有者，執行前請先確認路徑。

## 2. 啟動

```bash
docker compose up -d --build --wait
```

```bash
curl -fsS http://127.0.0.1:3000/readyz
```

看到 `{"status":"ready"}` 就代表啟動成功。

## 3. 設定 HTTPS

以 Caddy 為例，它會自動申請憑證：

```
media.example.com {
	@mcp path /mcp
	handle @mcp {
		reverse_proxy 127.0.0.1:3000 {
			flush_interval -1
		}
	}
	handle {
		respond 404
	}
}
```

使用其他反向代理時，請確認：

- 保留原本的 `Host` 標頭，否則 server 會回應 403。
- 關閉回應緩衝，才能即時收到進度。nginx 的設定是 `proxy_buffering off`。
- 讀取逾時要比最長的等待時間更久。`wait_seconds` 最多 300 秒，建議設為 330 秒以上。
- 依來源限制請求頻率。server 會限制同時處理的工作量，但不限制請求頻率。

## 4. 連接客戶端

以 Claude Code 為例：

```bash
claude mcp add --transport http ffmpeg https://media.example.com/mcp --header "Authorization: Bearer YOUR_TOKEN"
```

客戶端必須能自訂 `Authorization` 標頭。server 沒有內建 OAuth，只支援 OAuth 的客戶端無法直接連線，需要在前面加一個 OAuth 閘道。閘道驗證使用者後，再用這裡的 token 連到 server。

## 維運

### 健康檢查

| 路徑 | 說明 |
| --- | --- |
| `/healthz` | 程序正在執行 |
| `/readyz` | 可以接受任務，關閉期間回應 503 |

兩者都不需要 token，也不會透露設定。上面的 Caddy 設定不會對外公開這兩個路徑。

### 日誌和告警

```bash
docker compose logs -f ffmpeg-mcp
```

日誌是 JSON 格式，會記錄任務的開始、結束、狀態和耗時，不會記錄 token。啟動時會記錄媒體目錄。未預期的錯誤可能包含檔案路徑，請把日誌當作內部資料處理。建議針對下列情況設定告警：

- `level` 是 `error`
- `unauthorized request` 大量出現
- `job finished` 的 `code` 經常是 `TIMEOUT` 或 `LIMIT_EXCEEDED`
- 媒體磁碟空間不足

### 更換 token

1. 產生新 token，加到 `secrets/auth_tokens` 的新一行，然後執行 `docker compose restart`。
2. 把所有客戶端換成新 token。
3. 刪除舊 token 那一行，再重新啟動一次。

重新啟動會取消執行中的任務。請先用 `list_jobs` 確認沒有任務在執行。

### 更新和退回舊版

Dockerfile 使用的基礎映像和 FFmpeg 會持續推出安全更新，請定期重新建置，不要使用舊的快取。更新前先保留目前的映像：

```bash
docker tag ffmpeg-media-mcp:local ffmpeg-media-mcp:previous
```

```bash
docker compose build --pull --no-cache && docker compose up -d --wait
```

新版有問題時，改回舊映像：

```bash
docker tag ffmpeg-media-mcp:previous ffmpeg-media-mcp:local && docker compose up -d --no-build --force-recreate --wait
```

server 沒有資料庫，只需要備份媒體目錄、`.env` 和 `secrets`。

### 清理暫存檔

正常關閉時，未完成的輸出會自動刪除。如果主機斷電或程序被強制終止，媒體目錄可能留下 `.ffmpeg-mcp-*` 檔案。確認沒有任務在執行，或先停止服務，再列出這些檔案：

```bash
find media -type f -name '.ffmpeg-mcp-*'
```

確認清單無誤後，再手動刪除。

### 資源規劃

- **CPU**：編碼會盡量用滿可用的 CPU。增加同時執行的任務數之前，請先調高 `FFMPEG_MCP_CPUS`。
- **記憶體**：4K、AV1 或同時執行多個任務時，用量會明顯增加。如果容器因記憶體不足而被終止，請調高 `FFMPEG_MCP_MEMORY`，或減少同時執行的任務數。
- **磁碟**：同時執行的任務都會寫入暫存輸出，請預留足夠空間。大小和可用空間大約每 0.5 秒檢查一次，所以檔案可能會稍微超過上限。需要嚴格限制時，請使用檔案系統配額。

## 用 Docker 執行 stdio

```bash
docker build -t ffmpeg-media-mcp:local .
```

```json
{
  "mcpServers": {
    "ffmpeg": {
      "command": "docker",
      "args": [
        "run", "-i", "--rm", "--init", "--no-healthcheck", "--network", "none", "--read-only",
        "--tmpfs", "/tmp:size=512m,mode=1777", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges:true",
        "-e", "FFMPEG_MCP_TRANSPORT=stdio",
        "-v", "/absolute/path/to/media:/media",
        "ffmpeg-media-mcp:local"
      ]
    }
  }
}
```

這時工具看到的路徑是 `/media/...`，不是主機上的路徑。

## 發佈新版本

1. 更新 `CHANGELOG.md`。
2. 執行 `npm version <版本> --no-git-tag-version`，用 PR 合併這次變更，並確認 CI 通過。
3. 在合併後的 commit 建立並推送標籤，例如 `v1.0.1`。標籤必須和 `package.json` 的版本相同。
4. 等 Release 流程完成。

`release.yml` 會確認版本號，並再跑一次完整的 CI。映像和 npm 發佈預設都關閉。

### 發佈映像（選用）

目前只公開原始碼，不提供現成的映像。在 GitHub 儲存庫新增變數 `IMAGE_PUBLISH`，值設為 `true`，`release.yml` 就會把 amd64 和 arm64 映像發佈到 GHCR，然後自動驗證。啟用前請注意：

- 提供映像給別人前，要先符合其中各元件的授權要求，包括提供 GPL 元件對應的原始碼，也要確認編碼專利的要求。
- 儲存庫要有這個 GHCR 套件的寫入權限。如果公開的儲存庫能存取私人套件，它的 fork 也可能能存取。需要保持私人的映像，請改從私人儲存庫發佈。

### 發佈到 npm（選用）

如果也啟用了映像發佈，npm 會等映像驗證通過才發佈。要啟用的話：

1. 在 `package.json` 加入 `repository`，指向你的 GitHub 儲存庫。
2. 確認你擁有這個 npm 套件名稱。新套件可能要先手動發佈一次，才能設定 Trusted Publisher。
3. 在 npm 把 `release.yml` 設為這個套件的 Trusted Publisher。
4. 在 GitHub 儲存庫新增變數 `NPM_PUBLISH`，值設為 `true`。npm 不接受重複的版本，所以請從下一個版本開始啟用。

### 驗證已發佈的映像

這一節只適用於已啟用映像發佈的儲存庫。發佈映像後，`release.yml` 會自動執行 `verify-image.yml`，並傳入這次發佈的版本號和 digest。它會分別在 amd64 和 arm64 機器上：

1. 用版本標籤從 GHCR 下載映像，不會重新建置。
2. 確認映像的 digest 和架構。任一項不符就會失敗，不會執行冒煙測試。
3. 執行 `scripts/smoke-docker.sh`。

Release 流程裡的 `verify / smoke (amd64)` 和 `verify / smoke (arm64)` 都要通過。

也可以手動驗證已發佈的版本。先在該版本的 Release 流程中，從 `image` 工作的紀錄找到 `containerimage.digest`。接著到 GitHub 的 Actions 頁面選擇「Verify published image」，按「Run workflow」，再輸入版本號和 digest。也可以在專案目錄使用 GitHub CLI。版本號不要加 `v`，digest 要包含 `sha256:`：

```bash
gh workflow run verify-image.yml --ref main -f version=1.0.1 -f digest=sha256:YOUR_DIGEST
```

冒煙測試會檢查啟動、token 驗證、MCP 連線、文字和字幕濾鏡、非 root 執行和正常關閉，也會在容器內產生短片，透過 MCP 實際處理：

- 用交叉淡化合併影片、加上文字，以及燒錄字幕。
- 確認輸出的編碼和長度正確、檔案可以完整解碼，而且文字和字幕有出現在畫面上。
- 不指定字型，分別用 `add_text` 和燒錄字幕畫出中文的「體」和「國」、日文的「あ」和「カ」，以及韓文的「한」和「글」，確認同一種語言的兩個字看起來不同。缺少字型時，兩個字通常會變成相同的方框。

測試檔只放在容器的暫存空間，不會用到你的媒體資料夾。每種語言只檢查這兩個字，不會辨識字形是否正確。其他工具由 CI 的完整測試檢查，使用的是另外建置的映像。

驗證失敗時，不要移動或重複使用原本的標籤。請修正問題，再發佈新的修補版本。

### 掃描映像

`scan-image.yml` 每週一 03:17（UTC）會從目前的原始碼重新建置 amd64 和 arm64 映像，不使用舊的快取，再用 [Grype](https://github.com/anchore/grype) 掃描。也可以手動執行：

```bash
gh workflow run scan-image.yml --ref main
```

下列情況會失敗：

- 發現**已有修正版本**的高風險（High）或重大（Critical）漏洞。還沒有修正版本的漏洞不會列出，也不會造成失敗，所以掃描通過不代表映像沒有漏洞。
- 無法建置映像或完成掃描，例如無法更新漏洞資料庫。

**這項掃描不會檢查你正在使用的映像。** 即使掃描通過，舊映像仍可能有漏洞，請依照[更新和退回舊版](#更新和退回舊版)定期重新建置。也可以在自己的電腦掃描現有的映像：

```bash
scripts/scan-image.sh ffmpeg-media-mcp:local
```

掃描失敗時，請先確認受影響的套件。重新建置仍無法修正的話，可能要更新 npm 套件或基礎映像，或等 Debian 提供修正。

Grype 映像以 digest 固定在 `.github/grype/Dockerfile`，由 Dependabot 開 PR 更新。CI 不會執行漏洞掃描，所以合併這類 PR 前，要在該分支手動執行掃描：

```bash
gh workflow run scan-image.yml --ref <分支>
```
