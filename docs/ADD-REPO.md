# เพิ่ม repo ใหม่เข้า SonarQube (runbook)

สรุปจากการลงจริงครั้งแรก (2026-12-11, repo `task-management-backend`) ใช้ทำซ้ำทุกครั้งที่จะเอา repo ใหม่เข้า Sonar

---

## ทำครั้งเดียว (เสร็จแล้ว)

| ส่วน | สถานะ |
|---|---|
| EC2 | Amazon Linux 2023, region `ap-southeast-7`, VPC `10.50.0.0/24` |
| Security Group | **ไม่มี inbound เลย** เข้าเครื่องผ่าน SSM Session Manager เท่านั้น (instance มี IAM role `AmazonSSMManagedInstanceCore`) |
| เปิด/ปิดเครื่อง | EventBridge Scheduler start/stop ตามเวลางาน — ถ้าเครื่องปิดอยู่ job sonar จะรอคิวจนเครื่องเปิด |
| SonarQube | `/opt/iv-sonarqube` → `docker compose up -d`, bind `127.0.0.1:9000` |
| Quality Gate | `IV Way` เป็น default (new code: coverage ≥ 70%, duplication < 3%, ไม่มี blocker/critical) |
| Token | Global Analysis Token ชื่อ `iv-ci-global` (เก็บค่าไว้ที่ปลอดภัย ห้าม commit) |
| เครื่องมือบน EC2 | `scripts/setup-ec2.sh` (docker, sysctl, swap, git, unzip, gcc-c++/make/python3, **gnupg2-full**, user `gha`) |

เปิดหน้า SonarQube จากเครื่องเรา (ต้องมี AWS CLI + Session Manager plugin):

```bash
aws ssm start-session --region ap-southeast-7 --target <instance-id> \
  --document-name AWS-StartPortForwardingSession \
  --parameters '{"portNumber":["9000"],"localPortNumber":["9000"]}'
```

แล้วเปิด http://localhost:9000

อัปเดต script บนเครื่องก่อนเริ่มทุกครั้ง:

```bash
sudo -i                      # SSM เข้ามาเป็น ssm-user ต้องเป็น root ก่อน
cd /opt/iv-sonarqube && git pull
```

---

## เพิ่ม repo ใหม่ (ทำทุก repo)

ตัวอย่างใช้ repo ชื่อ `<repo>` ของ account `<owner>`

### 1. เช็ค repo ก่อน

- **ต้องเป็น private repo** (self-hosted runner บน public repo = ใครก็รันโค้ดบนเครื่องเราได้)
- ดู `package.json`:
  - มี script `test:cov` ไหม (NestJS มีให้) ถ้าไม่มี workflow จะใช้ `npm test -- --coverage`
  - Jest `coverageDirectory` ไปออกที่ `coverage/` ของ root ไหม (NestJS default: `rootDir: src` + `coverageDirectory: ../coverage` → `coverage/lcov.info` ✅)
- ดูว่าใช้ npm / pnpm / yarn (ดูจาก lock file **และ** Dockerfile ว่าจริง ๆ ใช้ตัวไหน) และ Node เวอร์ชันอะไร (ดูจาก workflow เดิมหรือ Dockerfile)
- มีโฟลเดอร์ test อะไรบ้าง (`src/**/*.spec.ts`, `test/*.e2e-spec.ts`) — ใส่เฉพาะโฟลเดอร์ที่มีจริงใน `sonar.tests`
- ใช้ Prisma ไหม (ถ้าใช้ ต้องมี step `prisma generate` ก่อน test)

### 2. ลง runner ให้ repo (personal account = ทีละ repo)

1. GitHub → repo → **Settings → Actions → Runners → New self-hosted runner** → Linux x64
2. ก๊อป **เฉพาะค่าหลัง `--token`** (อายุ ~1 ชม.) ไม่ต้องทำตามคำสั่งอื่นในหน้านั้น
3. บน EC2:

```bash
sudo -i
cd /opt/iv-sonarqube
bash scripts/add-runner.sh <owner>/<repo> <TOKEN>
```

สคริปต์จะโหลด runner ไปที่ `/opt/gha-runners/<owner>__<repo>/`, ตั้ง label `sonar`, รันเป็น user `gha` และติดตั้งเป็น service ให้

4. กลับไปหน้า Runners ใน GitHub ต้องเห็น runner สถานะ **Idle** (สีเขียว)

**ถ้าสคริปต์พัง ทำมือแทน** (วิธีที่ใช้ได้จริงรอบแรก):

```bash
sudo -i
su - gha                                   # home = /home/gha
mkdir -p ~/runner-<repo> && cd ~/runner-<repo>
curl -fsSLO https://github.com/actions/runner/releases/download/v2.339.0/actions-runner-linux-x64-2.339.0.tar.gz
# ถ้าหน้า GitHub ให้เช็ค hash: Amazon Linux ไม่มี shasum ใช้ sha256sum แทน
#   echo "<hash>  actions-runner-linux-x64-2.339.0.tar.gz" | sha256sum -c
tar xzf actions-runner-linux-x64-2.339.0.tar.gz
./config.sh --unattended --url https://github.com/<owner>/<repo> --token <TOKEN> \
  --name iv-sonar-<repo> --labels sonar --work _work
exit                                       # กลับเป็น root
cd /home/gha/runner-<repo>
./svc.sh install gha && ./svc.sh start && ./svc.sh status
```

> `svc.sh` ต้องรันเป็น **root** ส่วน `config.sh` ต้องรันเป็น **gha** (ห้ามรันเป็น root)

### 3. ตั้ง secrets ใน repo

Repo → **Settings → Secrets and variables → Actions → New repository secret**

| Name | Value |
|---|---|
| `SONAR_TOKEN` | ค่า Global Analysis Token `iv-ci-global` |
| `SONAR_HOST_URL` | `http://localhost:9000` (runner อยู่เครื่องเดียวกับ SonarQube) |

### 4. ใส่ไฟล์ 2 ไฟล์ใน repo

**ใช้คำสั่งสร้างให้อัตโนมัติ** — รันที่ root ของ repo (บนเครื่องเรา ต้องมี Node ≥ 18):

```bash
git switch -c chore/sonarqube
npx --yes github:Toptaab/iv-sonarqube init --dry-run   # ดูก่อนว่าจะเขียนอะไร ไม่แก้ไฟล์
npx --yes github:Toptaab/iv-sonarqube init             # เขียนไฟล์จริง (ไฟล์ที่มีอยู่แล้วจะข้าม เว้นแต่ใส่ --force)
```

คำสั่งนี้ตรวจให้เอง: NestJS / Next.js / monorepo (`apps/*`, `packages/*`), package manager (lockfile + Dockerfile + `packageManager`), Node version (`.nvmrc` → `engines` → workflow เดิม → Dockerfile), Prisma, jest/vitest, script `test:cov`, โฟลเดอร์ `src`/`test` ที่มีจริง, ที่ออก `lcov.info` จาก jest config แล้วเขียน:
- `sonar-project.properties` (projectKey `iv-<ชื่อ repo>`)
- `.github/workflows/sonar.yml` (install → prisma generate → test พร้อม coverage → scan)

ตัวเลือก: `--key iv-xxx` `--name "ชื่อ"` `--pm npm|pnpm|yarn` `--node 22` `--force` `--dir <path>`

**อ่านไฟล์ที่ได้ก่อน commit เสมอ** โดยเฉพาะ warnings ที่พิมพ์ออกมา (เช่น มีหลาย lockfile, ไม่เจอ test runner, vitest ต้องมี `@vitest/coverage-v8`)

ถ้าจะทำมือแทน ใช้ตัวอย่างด้านล่าง — สร้าง branch ใหม่ เช่น `chore/sonarqube` แล้วเพิ่ม:

**`sonar-project.properties`** (root ของ repo) — `projectKey` ใช้รูปแบบ `iv-<repo>` โปรเจกต์ใน SonarQube จะถูกสร้างเองตอน scan ครั้งแรก

<details><summary>Backend (NestJS + Jest)</summary>

```properties
sonar.projectKey=iv-<repo>
sonar.projectName=<ชื่อที่อ่านง่าย>
sonar.sourceEncoding=UTF-8

sonar.sources=src
sonar.tests=src,test
sonar.test.inclusions=**/*.spec.ts,**/*.e2e-spec.ts
# ไฟล์ test ต้องอยู่ใน exclusions ด้วย ไม่งั้น error "can't be indexed twice"
sonar.exclusions=**/node_modules/**,**/dist/**,**/coverage/**,**/*.d.ts,**/*.spec.ts,**/*.e2e-spec.ts

sonar.javascript.lcov.reportPaths=coverage/lcov.info
sonar.coverage.exclusions=**/*.module.ts,src/main.ts,**/*.dto.ts,**/*.entity.ts,**/*.interface.ts,**/*.enum.ts,**/*.constants.ts,src/config/**,src/types/**
sonar.typescript.tsconfigPaths=tsconfig.json
```
</details>

<details><summary>Frontend (Next.js + Jest/Vitest)</summary>

```properties
sonar.projectKey=iv-<repo>
sonar.projectName=<ชื่อที่อ่านง่าย>
sonar.sourceEncoding=UTF-8

# ใช้ src ถ้ามี ไม่งั้นใส่ app,components,lib,hooks ตามโฟลเดอร์ที่มีจริง
sonar.sources=src
sonar.tests=src
sonar.test.inclusions=**/*.test.ts,**/*.test.tsx,**/*.spec.ts,**/*.spec.tsx
sonar.exclusions=**/node_modules/**,**/.next/**,**/out/**,**/coverage/**,**/public/**,**/*.d.ts,**/*.test.ts,**/*.test.tsx,**/*.spec.ts,**/*.spec.tsx,**/*.stories.tsx

sonar.javascript.lcov.reportPaths=coverage/lcov.info
sonar.coverage.exclusions=**/layout.tsx,**/loading.tsx,**/error.tsx,**/not-found.tsx,**/*.config.{ts,js,mjs},next.config.*,middleware.ts,src/middleware.ts,**/*.stories.tsx,**/types/**
sonar.typescript.tsconfigPaths=tsconfig.json
```

Vitest ต้องตั้ง `test.coverage.reporter: ['text-summary', 'lcov']` และ `reportsDirectory: 'coverage'`
</details>

**`.github/workflows/sonar.yml`** — ก๊อปจาก `templates/.github/workflows/sonar.yml` แล้วปรับ:
- `node-version` ให้ตรงกับ workflow เดิม/Dockerfile (ลบ `node-version-file` ถ้า repo ไม่มี `.nvmrc`)
- install: `npm ci` / `pnpm install --frozen-lockfile` / `yarn install --frozen-lockfile` + `cache:` ให้ตรง
- ถ้าใช้ Prisma เพิ่มก่อน step test:

```yaml
      - name: Generate Prisma Client
        env:
          DATABASE_URL: postgresql://dummy:dummy@localhost:5432/dummy_db
        run: npx prisma generate
```

ตัวอย่างที่ใช้จริงอยู่ใน branch `chore/sonarqube` ของ `task-management-backend`

> **อย่าใส่เนื้อหา properties ลงในไฟล์ `.yml`** (รอบแรกเคยวางผิดไฟล์) และระวังบรรทัดติดกันตอนก๊อป

ไม่ต้องแก้ workflow เดิม (dev.yml, prd.yml) ไฟล์นี้รันแยกกันและไม่บล็อกอะไร

### 5. Merge เข้า main

- workflow สแกนเฉพาะ **push เข้า main** (Community Build เก็บได้ branch เดียว)
- ปุ่ม **Run workflow** ในแท็บ Actions จะโผล่ก็ต่อเมื่อไฟล์ `sonar.yml` อยู่บน main แล้วเท่านั้น
- merge PR → job `SonarQube` จะรันเองบน runner `sonar`

### 6. ดูผล

1. **GitHub → Actions → Sonar** (ชื่อ run เป็น `Sonar · <branch> · <commit message>`) → step `SonarQube scan` ต้องจบด้วย `EXECUTION SUCCESS`
2. **SonarQube → Administration → Projects → Background Tasks** → task ของ `iv-<repo>` ต้องเป็น **Success** (scanner ส่งเสร็จ แต่ server ประมวลผลต่ออีกพัก)
3. **Projects** → `iv-<repo>` → ดู Quality Gate, coverage, issues
   - แท็บ **Activity** แสดง version จาก `package.json` (`sonar.projectVersion`) ของแต่ละรอบ ถ้าตั้ง New Code = "Previous version" ให้ bump version ใน package.json ตอนออก release
4. ครั้งแรกทุกอย่างเป็น "overall code" — Quality Gate จะเริ่มวัด "new code" จาก scan ถัด ๆ ไป

---

## ปัญหาที่เจอแล้ว

| อาการ | สาเหตุ / แก้ |
|---|---|
| `failed to start gpg-agent` / `No dirmngr` / `Failed to import SonarSource public key` | AL2023 มี `gnupg2-minimal` → `sudo dnf swap -y gnupg2-minimal gnupg2-full` แล้ว Re-run job |
| `Invalid configuration provided for token` ตอนลง runner | token หมดอายุ / ก๊อปเกินมา (ทั้งบรรทัดหรือมีช่องว่าง) / ใช้ removal token → ขอ token ใหม่ ใส่เฉพาะค่า |
| `shasum: command not found` | Amazon Linux ใช้ `sha256sum` |
| `File ... can't be indexed twice` | `sonar.sources` กับ `sonar.tests` ซ้อนกัน (`src`) → ใส่ pattern ไฟล์ test ใน `sonar.exclusions` |
| `git: command not found` | `dnf install -y git` (setup-ec2.sh ทำให้แล้ว) |
| คำสั่งไม่มีสิทธิ์ / หาไฟล์ไม่เจอหลังเข้า SSM | SSM เข้ามาเป็น `ssm-user` → `sudo -i` ก่อน, repo อยู่ `/opt/iv-sonarqube`, runner อยู่ใต้ `/home/gha` หรือ `/opt/gha-runners` |
| job ค้าง `Waiting for a runner` | เครื่องปิดตาม schedule / runner offline (`systemctl list-units 'actions.runner.*'`) / label ไม่ใช่ `sonar` |
| Coverage 0% | ไม่มี `coverage/lcov.info` (test ไม่ได้รันหรือ coverageDirectory ไปที่อื่น) หรือ path ใน `sonar.javascript.lcov.reportPaths` ผิด |
| `PrismaConfigEnvError: Cannot resolve environment variable: DATABASE_URL` | Prisma 7 อ่าน `prisma.config.ts` ตั้งแต่ตอน install (postinstall) → ใส่ `env: DATABASE_URL: postgresql://dummy:dummy@localhost:5432/dummy_db` ที่ระดับ job (ใต้ `continue-on-error` ของ job) ไม่ต้องต่อ DB จริง; ถ้า config ใช้ตัวแปรอื่น (`DIRECT_URL`, `SHADOW_DATABASE_URL`) ใส่ dummy เพิ่มเหมือนกัน |
| `npm ci` พังตอน build `bcrypt` | ต้องมี `gcc-c++ make python3` (setup-ec2.sh ทำให้แล้ว) |
| test พังบางตัว | ไม่หยุด scan (`continue-on-error`) แต่ coverage จะต่ำกว่าจริง ควรแก้ test |

---

## Checklist สั้น

- [ ] repo เป็น private
- [ ] `git pull` ใน `/opt/iv-sonarqube`
- [ ] ลง runner (`add-runner.sh` หรือทำมือ) → GitHub เห็น Idle
- [ ] secrets `SONAR_TOKEN`, `SONAR_HOST_URL`
- [ ] `npx --yes github:Toptaab/iv-sonarqube init` → อ่านไฟล์ที่ได้ (projectKey, paths, node, test command)
- [ ] merge เข้า main → `EXECUTION SUCCESS` → Background Task Success → ดู Quality Gate
