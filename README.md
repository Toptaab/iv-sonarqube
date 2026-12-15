# iv-sonarqube

ทดลอง self-host **SonarQube Community Build** บน EC2 เครื่องเดียว + **GitHub Actions self-hosted runner** (label `sonar`) บนเครื่องเดียวกัน เพื่อให้ scan ไม่กินนาที GitHub Actions และไม่แตะ CI เดิม

> **เพิ่ม repo ใหม่เข้า Sonar → ดู [docs/ADD-REPO.md](docs/ADD-REPO.md)** (runbook ทีละขั้น + ปัญหาที่เจอแล้ว)
>
> สร้างไฟล์ sonar ให้ repo อัตโนมัติ (รันที่ root ของ repo): `npx --yes github:Toptaab/iv-sonarqube init --dry-run` แล้วตัด `--dry-run` เพื่อเขียนจริง

เวอร์ชันที่ pin ไว้ (เช็คเมื่อ 2026-12-11):

| ของ | เวอร์ชัน |
|---|---|
| SonarQube Community Build | `sonarqube:26.12.0.136340-community` |
| PostgreSQL | `postgres:18` |
| SonarSource/sonarqube-scan-action | `v8.5.1` |
| actions/checkout / setup-node | `v7` / `v7.2.0` |
| actions/runner | `2.339.0` (อัปเดตตัวเองหลังติดตั้ง) |
| community branch plugin (ทางเลือก) | `26.11.0` → image `mc1arke/sonarqube-with-community-branch-plugin:26.11.0.134175-community` |

```
.
├── docker-compose.yml          SonarQube + Postgres (+ Caddy HTTPS แบบ profile)
├── .env.example                ค่าที่ต้องตั้ง
├── Caddyfile                   reverse proxy + Let's Encrypt อัตโนมัติ
├── scripts/
│   ├── setup-ec2.sh            ติดตั้ง Docker, sysctl, swap, user `gha`
│   ├── add-runner.sh           ลง runner ทีละ repo (personal account)
│   └── setup-quality-gate.sh   สร้าง Quality Gate บริษัท "IV Way"
└── templates/                  ไฟล์สำหรับก๊อปไปใส่ repo ลูกค้า
    ├── .github/workflows/sonar.yml
    └── sonar-project.properties
```

---

## 0. ข้อควรรู้ก่อนเริ่ม

- **Community Build วิเคราะห์ได้ทีละ 1 branch ต่อโปรเจกต์** ไม่มี PR decoration / branch analysis ถ้าสแกน PR จะทับผลของ main ดังนั้น workflow ตั้งไว้ให้สแกนเฉพาะ push เข้า `main` จนกว่าจะเปิดใช้ plugin (ขั้นที่ 8)
- **ห้ามใช้ self-hosted runner กับ public repo** ใครก็ fork แล้วเปิด PR รันโค้ดบนเครื่องเราได้ ใช้กับ private repo เท่านั้น (workflow ข้าม PR จาก fork ให้อีกชั้น)
- runner ใช้ user `gha` ที่ **ไม่อยู่ใน group docker** (อยู่ใน docker = root บนเครื่อง) ถ้า job ไหนต้องใช้ docker ให้คิดใหม่ก่อน
- เครื่องเดียวทำทั้ง SonarQube (~3–4 GB RAM) และ build/test ของ runner ถ้ามีหลาย repo รันพร้อมกันอาจตึง ดู log/CloudWatch ช่วงทดลอง

## 1. สร้าง EC2

| ค่า | แนะนำ |
|---|---|
| Instance | `t3.large` (2 vCPU / 8 GB) ขั้นต่ำ, `m7i.large`/`t3.xlarge` ถ้า runner ทำงานหนัก |
| AMI | Amazon Linux 2023 หรือ Ubuntu 24.04 (x86_64) |
| Disk | gp3 30–50 GB |
| IP | Elastic IP (ถ้าจะใช้โดเมน/HTTPS) |
| IAM role | ไม่ต้องมีสิทธิ์อะไร (ถ้าจะใช้ SSM Session Manager แทน SSH ให้แนบ `AmazonSSMManagedInstanceCore`) |

**Security Group** เลือก 1 แบบ:

- **A. จำกัด IP (ง่ายสุด):** inbound `9000/tcp` จาก IP ออฟฟิศ/VPN เท่านั้น, `22/tcp` จาก IP แอดมิน (หรือไม่เปิดเลยถ้าใช้ SSM)
- **B. HTTPS:** inbound `80,443/tcp` (80 ใช้ออก cert), ไม่เปิด 9000, ตั้ง `SONAR_BIND=127.0.0.1` ใน `.env` แล้วใช้ `--profile https`

Outbound ปล่อยทั้งหมด (runner ต้องคุยกับ github.com ผ่าน 443 ขาออก ไม่ต้องเปิด inbound ให้ GitHub)

> runner อยู่เครื่องเดียวกับ SonarQube → ใช้ `SONAR_HOST_URL=http://localhost:9000` ได้เลย GitHub ไม่ต้องเข้าถึง SonarQube

## 2. ติดตั้งเครื่อง

Session Manager จะ login เป็น `ssm-user` ให้สลับเป็น root ก่อน แล้ววาง repo ไว้ที่ `/opt` (ไม่ใช่ home ของ ssm-user)

```bash
sudo -i
dnf install -y git        # Amazon Linux 2023 ไม่มี git มาให้ (Ubuntu: apt-get install -y git)
git clone https://github.com/Toptaab/iv-sonarqube.git /opt/iv-sonarqube
cd /opt/iv-sonarqube
bash scripts/setup-ec2.sh
```

สคริปต์ทำ: Docker + compose plugin, `vm.max_map_count=524288`, `fs.file-max=131072`, swap 4 GB (`SWAP_GB=0` เพื่อข้าม), user `gha` + `/opt/gha-runners`

## 3. รัน SonarQube

```bash
cp .env.example .env
sed -i "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(openssl rand -base64 24 | tr -d '/+=')|" .env
docker compose up -d                 # แบบ A
# docker compose --profile https up -d   # แบบ B (ตั้ง SONAR_DOMAIN + DNS ก่อน)
docker compose logs -f sonarqube     # รอจนเห็น "SonarQube is operational"
```

เปิด `http://<EIP>:9000` (หรือ `https://<SONAR_DOMAIN>`) → login `admin` / `admin` → **เปลี่ยนรหัสทันที**

ตั้งค่าที่ควรทำทันที (Administration):
- Configuration → General Settings → Security → **Force user authentication = On**
- Configuration → General Settings → General → **Server base URL** = URL จริง

## 4. Quality Gate บริษัท

เกณฑ์ (new code): coverage ≥ 70%, duplication < 3%, ไม่มี issue ระดับ blocker/critical(high)

```bash
# My Account → Security → Generate token (type: User token) ด้วย admin
SONAR_ADMIN_TOKEN=squ_xxx bash scripts/setup-quality-gate.sh
```

หรือทำมือ: Quality Gates → Create "IV Way" → Add condition ตามเกณฑ์ → Set as Default

ตั้ง **New Code definition** = "Previous version" หรือ "Number of days: 30" (Administration → Configuration → New Code) ให้เหมาะกับโปรเจกต์

## 5. Token สำหรับ scan

**แนะนำ: Global Analysis Token ตัวเดียวใช้ทุก repo** — My Account → Security → Generate Tokens → Type **Global Analysis Token** (สร้างด้วย admin) โปรเจกต์จะถูกสร้างอัตโนมัติตอน scan ครั้งแรกตาม `sonar.projectKey` ไม่ต้องกด Create project เอง และได้ Quality Gate default (IV Way) อัตโนมัติ

ทางเลือก: สร้างโปรเจกต์เอง (Projects → Create project → Local project) แล้วใช้ **Project Analysis Token** แยกต่อ repo — ปลอดภัยกว่าแต่ต้องทำมือทุก repo

> token มี 3 แบบ อย่าสลับกัน: `SONAR_ADMIN_TOKEN` (User token ของ admin) ใช้กับ `setup-quality-gate.sh` เท่านั้น · Global/Project Analysis Token ใช้เป็น `SONAR_TOKEN` ใน GitHub

## 6. ลง runner ให้ repo (ทีละ repo)

GitHub repo → Settings → Actions → Runners → **New self-hosted runner** → ก๊อปแค่ค่าหลัง `--token` (อายุ ~1 ชม.) **ไม่ต้องทำตามคำสั่ง download/`shasum`/`config.sh` ในหน้านั้น** สคริปต์ทำให้แล้ว (ถ้าจะทำมือบน Amazon Linux ใช้ `sha256sum` แทน `shasum`)

```bash
sudo bash scripts/add-runner.sh <owner>/<repo> <TOKEN>
# รับ URL เต็มได้:  sudo bash scripts/add-runner.sh https://github.com/<owner>/<repo> <TOKEN>
```

ได้ runner ชื่อ `<host>-<owner>-<repo>` labels `self-hosted, linux, x64, sonar` รันเป็น systemd service (รีบูตแล้วกลับมาเอง) แต่ละ repo แยกโฟลเดอร์ใน `/opt/gha-runners/`

ถอด runner: เอา removal token จากหน้า Runners → `sudo bash scripts/add-runner.sh --remove <owner>/<repo> <TOKEN>`

- runner รันเป็น user `gha` (home `/home/gha`) ไฟล์ runner อยู่ `/opt/gha-runners/<owner>__<repo>/` log ดูด้วย `journalctl -u 'actions.runner.*' -f`
- **repo ใน GitHub Organization** (เช่น `intervision2024`): ลง runner ระดับ org ครั้งเดียวใช้ได้ทุก repo — org → Settings → Actions → Runners → New runner แล้ว `sudo bash scripts/add-runner.sh https://github.com/<org> <TOKEN>` (ถ้า org มี public repo ให้ตั้ง runner group จำกัดเฉพาะ private repo)
- personal account ไม่มี runner ระดับ org ต้องลงทีละ repo

## 7. ใส่ workflow ใน repo (ไม่แตะ CI เดิม)

1. ก๊อป `templates/.github/workflows/sonar.yml` → `.github/workflows/sonar.yml` ของ repo (ไฟล์ใหม่แยก ไม่แก้ workflow เดิม)
2. ก๊อป `templates/sonar-project.properties` → root ของ repo แก้ `sonar.projectKey` + paths (มีตัวอย่าง monorepo NestJS + Next.js)
3. workflow รัน test **ก่อน** scan เสมอ (Sonar ไม่รัน test เอง อ่านแค่ `coverage/lcov.info`): ใช้ `npm run test:cov` ถ้ามี (NestJS มีให้) ไม่งั้น `npm test -- --coverage` · Jest ค่า default ออก lcov อยู่แล้ว ถ้าตั้ง `coverageReporters` เองต้องมี `'lcov'` / Vitest `coverage.reporter: ['text-summary','lcov']`
   - `sonar.sources` กับ `sonar.tests` ใช้ `src` ร่วมกันได้ แต่ต้องใส่ pattern ไฟล์ test ใน `sonar.exclusions` ด้วย (template ใส่ให้แล้ว) ไม่งั้น scan error ว่าไฟล์ถูก index ซ้ำ
4. ปรับ step install/test ใน workflow ให้ตรง package manager (npm/pnpm/yarn) และ `.nvmrc`
5. Repo → Settings → Secrets and variables → Actions:
   - Secret `SONAR_TOKEN` = Global (หรือ Project) Analysis Token
   - Secret `SONAR_HOST_URL` = `http://localhost:9000`
6. push เข้า main (หรือกด Run workflow) → ดูผลใน SonarQube

ช่วงแรก job เป็น **non-blocking** (`continue-on-error: true`) ไม่ทำให้ PR แดง เมื่อทีมพร้อม:
- เปิด `-Dsonar.qualitygate.wait=true` ใน step scan
- ลบ `continue-on-error` ระดับ job
- (ทางเลือก) ตั้ง branch protection ให้ check `SonarQube` เป็น required

## 8. (ทางเลือก) PR + branch analysis ด้วย community branch plugin

[mc1arke/sonarqube-community-branch-plugin](https://github.com/mc1arke/sonarqube-community-branch-plugin) — ของ third-party ไม่ได้รับ support จาก SonarSource, เวอร์ชัน plugin ต้องตรงกับเวอร์ชัน SonarQube เป๊ะ (ช้ากว่า official ~1 release) และ README ของ plugin เตือนว่าอัปเกรดผิดเวอร์ชันอาจทำข้อมูลเสีย → **backup DB ก่อนเปลี่ยน**

```bash
# .env
SONARQUBE_IMAGE=mc1arke/sonarqube-with-community-branch-plugin:26.11.0.134175-community
```

> สลับจาก 26.12 → 26.11 คือการ **downgrade** ซึ่ง SonarQube ไม่รองรับ ถ้าจะใช้ plugin ให้ตัดสินใจ **ก่อน** เริ่มใช้งานจริง (หรือลบ volume เริ่มใหม่ตอนยังทดลอง)

จากนั้นใน repo ตั้ง Variable `SONAR_BRANCH_PLUGIN=true` → workflow จะสแกน PR และ develop ด้วย (PR decoration บน GitHub ต้องตั้ง GitHub App เพิ่ม ดูเอกสาร plugin)

ทางเลือกที่ถูกลิขสิทธิ์: Developer Edition (เสียเงิน) หรือ SonarQube Cloud

## 9. ดูแลรักษา

```bash
# backup DB (ทำก่อนอัปเกรดทุกครั้ง)
mkdir -p backups && docker compose exec -T db pg_dump -U sonar -Fc sonar > backups/sonar-$(date +%F).dump

# อัปเกรด: แก้ SONARQUBE_IMAGE ใน .env แล้ว
docker compose pull && docker compose up -d
# เปิด http://<host>:9000/setup ถ้าระบบขอ DB migration

# ดู runner
systemctl list-units 'actions.runner.*'
```

- EBS snapshot รายวันผ่าน **AWS Data Lifecycle Manager** ง่ายกว่า pg_dump สำหรับช่วงทดลอง
- ประหยัดค่าเครื่อง: **AWS Instance Scheduler** หรือ EventBridge Scheduler start/stop นอกเวลางาน (เช่น 08:00–20:00 จ.–ศ.) — ตอนเครื่องปิด job sonar จะ queue รอ (สูงสุด 24 ชม.) แล้วถูก cancel ซึ่งไม่กระทบ CI เดิมเพราะเป็น workflow แยก
- Community Build ออกใหม่ทุกเดือน อัปเกรดทีละเวอร์ชันตาม release notes

## 10. รายงานรายเดือนสำหรับผู้บริหาร

รันจาก Mac ผ่าน SSM port-forward ได้ไฟล์ Word รูปแบบเอกสาร Inter Vision:

```bash
npx --yes github:Toptaab/iv-sonarqube#main report --month 2026-12
```

ตั้งค่า token + รายละเอียด: [docs/REPORT.md](docs/REPORT.md)

## Troubleshooting

| อาการ | แก้ |
|---|---|
| container sonarqube restart วน, log มี `max virtual memory areas vm.max_map_count` | รัน `setup-ec2.sh` ใหม่ / `sysctl vm.max_map_count` |
| `Invalid configuration provided for token` ตอน add-runner | token หมดอายุ/ใช้ token ผิดหน้า (repo vs org) หรือก๊อปมาทั้งบรรทัด ให้ใส่แค่ค่าหลัง `--token` ขอ token ใหม่แล้วรันซ้ำ (สคริปต์ตัดช่องว่าง/CR ให้แล้ว) |
| scan-action error `failed to start gpg-agent` / `No dirmngr` / `Failed to import SonarSource public key` | Amazon Linux 2023 มี gnupg แบบ minimal: `sudo dnf swap -y gnupg2-minimal gnupg2-full` (setup-ec2.sh เวอร์ชันใหม่ทำให้แล้ว) แล้ว re-run job |
| `npm ci` พังตอน build `bcrypt` (node-gyp) | ลง `gcc-c++ make python3` (Ubuntu: `build-essential python3`) — setup-ec2.sh ทำให้แล้ว |
| `File ... can't be indexed twice` | ใส่ pattern ไฟล์ test ใน `sonar.exclusions` |
| job ค้าง "Waiting for a runner" | runner offline: `systemctl status 'actions.runner.*'` หรือ labels ไม่ตรง `[self-hosted, sonar]` |
| Coverage 0% | ไม่มี `coverage/lcov.info` หรือ path ใน `sonar.javascript.lcov.reportPaths` ผิด / path ใน lcov เป็น absolute จากเครื่องอื่น |
| `Not authorized` ตอน scan | `SONAR_TOKEN` ผิด/หมดอายุ หรือเป็น token ของโปรเจกต์อื่น |
| scan PR แล้วผลของ main เปลี่ยน | Community ไม่มี branch support → อย่าเปิด `SONAR_BRANCH_PLUGIN` ถ้ายังไม่ลง plugin |
