# รายงานคุณภาพโค้ดสำหรับผู้บริหาร (รันจาก Mac)

คำสั่ง `iv-sonar report` ดึงข้อมูลจาก SonarQube ผ่าน Web API แล้วสร้างรายงานภาษาไทยรูปแบบเอกสาร Inter Vision (.docx)
ไม่ต้องติดตั้งอะไรบน EC2 เพิ่ม ใช้แค่ SSM port-forward ที่ใช้เปิดหน้าเว็บอยู่แล้ว

## สิ่งที่อยู่ในรายงาน

1. **สรุปสำหรับผู้บริหาร** — Quality Gate ผ่านกี่โปรเจกต์, coverage รวม (ถ่วงน้ำหนักตามขนาดโค้ด), issue ร้ายแรงที่ค้าง, แนวโน้มเดือนนี้
2. **ภาพรวมรายโปรเจกต์** — gate, coverage, issue + เกรด 3 ด้าน, โค้ดซ้ำ, scan ล่าสุด
3. **แนวโน้มประจำเดือน** — ค่าต้นเดือนเทียบปลายเดือน (ดีขึ้น/แย่ลง)
4. **โปรเจกต์ที่ gate ไม่ผ่าน** — เงื่อนไขที่ตก
5. **Issue Blocker/High ที่ค้าง** — 5 รายการแรกต่อโปรเจกต์ (ไฟล์ + บรรทัด)
6. **ขอบเขตและข้อจำกัด** — main branch เท่านั้น, ข้อจำกัด Community, history เริ่ม 2026-12-15 + อภิธานศัพท์

## ตั้งค่าครั้งแรก

### 1. สร้าง token แบบอ่านอย่างเดียว

token ที่ใช้ scan (analysis token) **ใช้ไม่ได้** ต้องเป็น user token

แนะนำสร้าง user แยกไว้ทำรายงาน:

1. Administration → Security → Users → **Create User** เช่น `report-bot`
2. Administration → Security → Global Permissions: ไม่ต้องให้สิทธิ์อะไร
   (ค่าเริ่มต้นทุกโปรเจกต์ให้กลุ่ม `sonar-users` มี **Browse** อยู่แล้ว ถ้าโปรเจกต์ไหนตั้ง private ให้เพิ่ม Browse ให้ user นี้)
3. login เป็น `report-bot` (หรือ admin กด Tokens ที่แถว user นั้น) → **Generate Token** ชนิด *User Token*

### 2. สร้าง `.env` ในโฟลเดอร์ที่จะเก็บรายงานบน Mac

```bash
mkdir -p ~/sonar-reports && cd ~/sonar-reports
cat > .env <<'ENV'
SONAR_REPORT_TOKEN=squ_xxxxxxxxxxxxxxxx
# SONAR_URL=http://localhost:9000        # ค่าเริ่มต้น
# REPORT_AUTHOR=ฝ่ายพัฒนาระบบ             # ชื่อผู้จัดทำบนปก
# IV_DOCS_DIR=/path/to/intervision-docs  # ถ้าหา template ไม่เจอเอง
ENV
chmod 600 .env
```

> `.env` เก็บ token — ห้าม commit ขึ้น git

## รันทุกเดือน

เทอร์มินัลที่ 1: เปิด port-forward (ค้างไว้)

```bash
aws ssm start-session --target <INSTANCE_ID> --region ap-southeast-7 \
  --document-name AWS-StartPortForwardingSession \
  --parameters '{"portNumber":["9000"],"localPortNumber":["9000"]}'
```

เทอร์มินัลที่ 2:

```bash
cd ~/sonar-reports
npx --yes github:Toptaab/iv-sonarqube#main report                  # เดือนปัจจุบัน
npx --yes github:Toptaab/iv-sonarqube#main report --month 2026-12  # ระบุเดือน
npx --yes github:Toptaab/iv-sonarqube#main report --list                 # ดู project key ทั้งหมดในระบบ
npx --yes github:Toptaab/iv-sonarqube#main report --project <KEY>        # เฉพาะโปรเจกต์ (key จาก --list)
```

ผลลัพธ์อยู่ใน `reports/`:

| ไฟล์ | ใช้ทำอะไร |
|---|---|
| `sonar-report-YYYY-MM.docx` | ส่งผู้บริหาร (template Inter Vision) |
| `sonar-report-YYYY-MM.md` | อ่านเร็ว / แปะ chat |
| `sonar-report-YYYY-MM.json` | ข้อมูลดิบ (spec ของเอกสาร) |

### ตัวเลือก

| flag | ความหมาย |
|---|---|
| `--month YYYY-MM` | เดือนที่ต้องการ (ค่าเริ่มต้น = เดือนนี้ เวลาไทย) |
| `--list` | แสดง project key + ชื่อ ที่ดึงจาก SonarQube แล้วจบ |
| `--project KEY` | เฉพาะโปรเจกต์ที่ระบุ (ใส่ key หรือชื่อก็ได้ หลายตัวคั่นด้วย `,` หรือใส่ซ้ำหลายครั้ง) ชื่อไฟล์จะต่อท้ายด้วย key |
| `--out DIR` | โฟลเดอร์ผลลัพธ์ (ค่าเริ่มต้น `reports`) |
| `--url URL` | SonarQube URL (แทน `SONAR_URL`) |
| `--author NAME` | ชื่อผู้จัดทำบนปก |
| `--pdf` | แปลงเป็น PDF ด้วย LibreOffice (`brew install --cask libreoffice`) |

## หมายเหตุ

- **Template .docx** ใช้ตัวสร้างจาก skill `intervision-docs` ที่ติดตั้งใน Claude บนเครื่อง (โลโก้/ฟอนต์บริษัทไม่ได้อยู่ใน repo public นี้)
  ถ้าหาไม่เจอ สคริปต์ยังสร้าง `.md` + `.json` ให้ และบอกให้ตั้ง `IV_DOCS_DIR`
- ค่า "ต้นเดือน" = ผล scan ล่าสุด *ก่อน* วันที่ 1 (ถ้าไม่มี ใช้ scan แรกของเดือน) — เดือนแรกหลังติดตั้งจึงเทียบจาก scan แรก
- error `401` = token ผิด/หมดอายุ, `403` = user ไม่มีสิทธิ์ Browse, `connect ECONNREFUSED` = ยังไม่ได้เปิด port-forward
