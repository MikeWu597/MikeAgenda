# 学期、授课周与 Reading Week

## 更新与使用

1. 备份 `database.db`。更新服务端并重启，启动时自动补齐表和字段。原有课程及启用状态保留。
2. 更新 iOS 应用，网页端重新载入课程表。使用不占用周号的 Reading Week 前，请先更新所有查看课表的客户端。旧版本会继续按自然周号显示课程。
3. 在「课程表 → 学期设置」填写学期名称，分别选中第一周和最后一周内的任意一天。检查对齐后的起止日期。
4. 在 Reading Week 区域点选一个或多个停课周，用「占用周号」开关设置本学期所有停课周的编号方式。保存后对所有课程生效。
5. 在「添加课程」或「全部课程」编辑授课周次。周课表仅显示当前选中周的有效课程，全部课程可查看停用课程和原始授课规则。

## 周次规则

- 同一服务实例使用一个当前学期。周一至周日为一周。日期按本地日历解释，跨年和夏令时不会改变周号。
- 未设置学期时原有课程每周重复。设置后，学期外和 Reading Week 没有课。新学期与升级前已有的学期默认开启「占用周号」。
- 关闭「占用周号」后，周课表仍可逐周查看停课日期。授课周号从 1 开始，遇到停课周时暂停编号。课程按顺延后的周号匹配，包含单周、双周和自定义授课周。切换开关不会移动停课日期或延长学期。

例如在第二、第三个自然周连续停课，安排在第 4 周的课会按下表上课。

| 占用周号 | 自然周 1 | 自然周 2 | 自然周 3 | 自然周 4 | 自然周 5 | 自然周 6 |
| --- | --- | --- | --- | --- | --- | --- |
| 开启 | 第 1 周 | 第 2 周停课 | 第 3 周停课 | **第 4 周上课** | 第 5 周 | 第 6 周 |
| 关闭 | 第 1 周 | 停课 | 停课 | 第 2 周 | 第 3 周 | **第 4 周上课** |

- 「全部」代表每周，学期延长时覆盖新增周次。「单周」「双周」和手动勾选会保存具体周号。只有停用课程可以保存空周次列表。
- 改动第一周时保留周号。缩短学期、增加停课周或关闭「占用周号」时，如果已有周次越界，保存前会列出受影响的停课周和课程。确认后才会移除越界周次，若某门课的指定周次全部被移除，将保留课程并停用。重新开启开关不会自动恢复已确认移除的周次。
- 同一天有时间交集且至少共享一个实际授课周时，保存课程会提示冲突，可确认后保留两门课。

## 接口与数据

所有接口沿用 `session` 请求头，POST 也接受 JSON 请求体中的 `session`。写入成功时返回最新的 `semester` 和 `courses`。GET 课程接口保留全部课程，调用方使用学期和所选日期筛选，避免遗漏未启用课程。

课程接口在成功响应的顶层返回 `supports_reading_week_numbering: true`，首次设置学期前也会返回。旧版服务端缺少此标记时，客户端沿用占用周号的规则并禁用开关。

| 方法和路径 | 约定 |
| --- | --- |
| `GET /api/getSemester` | 返回 `semester`，未设置时为 `null` |
| `GET /api/getCourses` | 返回 `semester` 与 `courses` 的一致快照 |
| `POST /api/setSemester` | 提交 `name`、`start_date`（周一）、`end_date`（周日）、`reading_weeks`、`reading_weeks_counted`、`semester_revision` |
| `POST /api/addOrUpdateCourse` | 原课程字段加 `semester_id`、`semester_revision` 及 `teaching_weeks`。传入已有 `id` 时更新 |
| `POST /api/deleteCourse` | 提交课程 `id`，删除整门课程 |

日期使用 `YYYY-MM-DD`，时间使用 `HH:mm`。`day` 沿用周日 0、周一至周六 1–6。两个周次数组均从 1 开始，写入时去重排序。更新时省略周次字段或编号开关将保留已有设置。

| 字段 | 含义 |
| --- | --- |
| `week_count` | 起止日期之间的自然周总数，含停课周 |
| `reading_weeks` | 停课周在学期中的自然周序号，范围为 1 至 `week_count`。传 `[]` 清空 |
| `reading_weeks_counted` | 布尔值，默认 `true`。传 `false` 时所有停课周不占用周号 |
| `numbered_week_count` | 服务端计算的最大周号。开启时等于 `week_count`，关闭时扣除所有停课周，可为 0 |
| `teaching_weeks` | 授课周号，范围为 1 至 `numbered_week_count`。`null` 表示每周，`[]` 表示未安排周次 |

写入学期或课程时，将读取到的 `semester.revision` 作为 `semester_revision` 传回，首次设置传 0。HTTP 409 的 `code` 决定后续操作。

| code | 处理 |
| --- | --- |
| `SEMESTER_CHANGED` | 重新获取课表，按最新学期核对修改 |
| `TRIM_WEEKS` | 展示影响范围，用户确认后附带 `confirm_trim: true` 与本次返回的 `confirmation_id` 重试 |
| `COURSE_CONFLICT` | 展示冲突课程，用户确认后附带 `allow_conflict: true` 与本次返回的 `confirmation_id` 重试 |

## 验证

在服务端仓库安装依赖后运行 `npm run test:courses`。接口测试使用临时 SQLite 数据库和本地端口，日历测试使用网页与首页共用的筛选函数。

在 iOS 仓库根目录运行共享课表逻辑测试。

```sh
swiftc Shared/Course.swift Shared/CourseSchedule.swift Tests/CourseScheduleChecks.swift -o /tmp/check-schedule
TZ=Asia/Hong_Kong /tmp/check-schedule
TZ=America/New_York /tmp/check-schedule
```
