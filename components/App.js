"use client";

import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import {
  LayoutDashboard, Users, Video, CheckSquare, BarChart3, Wallet, UserCog,
  Plus, X, Pencil, Trash2, Instagram, ExternalLink, Sparkles, ChevronRight,
  ChevronLeft, Menu, Eye, EyeOff, Calendar, TrendingUp, FileText,
  Link2, Loader2, Camera, Scissors, MessageSquare, Send, Clock,
  CircleCheck, Circle, ArrowLeft, Building2, User, MapPin, Info, Copy,
  ClipboardList, MessageCircle, Megaphone, UserCheck, Image as ImageIcon,
  DollarSign, LogOut, RefreshCw, Mic, Mail
} from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import { fetchAll, upsertRow, deleteRow, bulkUpsert } from "@/lib/db";

const STAGES = [
  { key: "shoot", label: "撮影完了", icon: Camera },
  { key: "edit_request", label: "編集指示完了", icon: MessageSquare },
  { key: "editing", label: "編集完了", icon: Scissors },
  { key: "edit_done", label: "チェック完了", icon: CheckSquare },
  { key: "posted", label: "投稿完了", icon: Send },
];
const STAGE_FILTER_OPTIONS = [
  { key: "shoot", label: "撮影未完了", test: r => r.completedStages < 1 },
  { key: "edit_request", label: "編集指示未完了", test: r => r.completedStages < 2 },
  { key: "editing", label: "編集未完了", test: r => r.completedStages < 3 },
  { key: "edit_done", label: "チェック未完了", test: r => r.completedStages < 4 },
  { key: "posted", label: "投稿未完了", test: r => r.completedStages < 5 },
];

const TASK_SUBSECTIONS = [
  { key: "", label: "全体表示" },
  { key: "editors", label: "各編集者のタスク" },
  { key: "setup", label: "初期設定未完了一覧" },
  { key: "shoot", label: "撮影待ち" },
  { key: "edit_instructions", label: "編集指示待ち" },
  { key: "cut", label: "①カット待ち" },
  { key: "draft", label: "②初稿待ち" },
  { key: "check", label: "③チェック待ち" },
  { key: "cutincomplete", label: "①カット未完成一覧" },
  { key: "draftincomplete", label: "初稿未完成一覧（カット済み）" },
  { key: "editing", label: "編集中一覧" },
  { key: "needcheck", label: "要チェック一覧" },
  { key: "checking", label: "チェック中一覧" },
  { key: "clientcheck", label: "クライアントの確認待ち" },
  { key: "post", label: "④投稿待ち" },
  { key: "posted", label: "投稿完了一覧（直近1ヶ月）" },
];

const ROLES = [
  { key: "admin", label: "統括管理者", color: "coral", icon: UserCog },
  { key: "editor", label: "動画編集者", color: "teal", icon: Scissors },
  { key: "shooter", label: "動画撮影者", color: "amber", icon: Camera },
  { key: "designer", label: "画像作成者", color: "purple", icon: ImageIcon },
  { key: "director", label: "ディレクター", color: "gray", icon: UserCog },
  { key: "sns", label: "SNS運用担当", color: "red", icon: Send },
];
const SELECTABLE_ROLES = ROLES.filter(r => r.key !== "admin");
// AI社員（実在スタッフではない、①カット・②初稿のみ選択できる仮想担当者）の固定ID。
// profilesテーブルに同じidで1行だけ登録しておく必要がある（supabase/schema.sqlの移行SQLを参照）。
const AI_STAFF_ID = "00000000-0000-4000-8000-0000000000a1";

// 実績の集計基準日：動画制作管理に「登録した年月」ではなく、スタッフが予定表（スケジュール）に登録した
// 着手日・完了日（未入力なら開始日）を基準に、その工程がどの月の実績になるかを判定する。
// スケジュールが登録されていない場合や、スケジュール機能のない工程（④投稿）は、実際の完了日→登録年月の順にフォールバックする。
function stageMonthFromSchedule(reel, editTask, calendarEvents) {
  const ev = (calendarEvents || []).find(e => e.type === "edit" && e.editTask === editTask && e.reelIds && e.reelIds.length === 1 && e.reelIds[0] === reel.id);
  const d = ev && (ev.endDate || ev.startDate);
  return (d ? d.slice(0, 7) : "") || reel.yearMonth || "";
}
function shootMonthFromSchedule(reel, staffId, calendarEvents) {
  const ev = (calendarEvents || []).find(e => e.type === "shoot" && e.staffId === staffId && e.reelIds && e.reelIds.includes(reel.id));
  const d = ev && (ev.endDate || ev.startDate);
  return (d ? d.slice(0, 7) : "") || reel.yearMonth || "";
}

// 経理管理「スタッフ実績集計」で使う、①〜④それぞれの工程の定義（工数は使わず、完了1件ごとに定額の単価を適用する）
// roleGetter(reel): その工程の担当者IDを返す関数 / test(reel): その工程が完了しているかどうか
// monthOf(reel, calendarEvents): その工程の実績を計上する年月（スケジュールの着手・完了日が基準。無ければ実際の完了日→登録年月）
// rateKey: payRatesの中の対応する単価項目（nullなら単価計算の対象外・件数のみ集計）
// 動画のタイプ区分：定型／クリエイティブ／ショートドラマ。クリエイティブはさらに尺（秒数）に応じてA/B/Cに分かれるが、
// この判定は動画登録時点ではまだできないため、③チェックが完了した時点でディレクターが書き出し済みの動画を
// 確認し、尺区分（A/B/C）を判定・設定する運用とする（判定するまでは定型と同じ単価を既定値として扱う）。
// ショートドラマは尺区分による細分化はせず、単独の報酬区分として扱う。
const VIDEO_FORMAT_OPTIONS = [
  { key: "fixed", label: "定型" },
  { key: "creative", label: "クリエイティブ" },
  { key: "shortdrama", label: "ショートドラマ" },
];
const CREATIVE_TIER_OPTIONS = [
  { key: "A", label: "Aクリエイティブ（〜25秒）" },
  { key: "B", label: "Bクリエイティブ（〜45秒）" },
  { key: "C", label: "Cクリエイティブ（〜60秒）" },
];
// ③チェックの単価は、定型／Aクリエイティブ／Bクリエイティブ／Cクリエイティブ／ショートドラマの5パターンで別々に設定できるようにする
// （経理管理の報酬単価設定ページでそれぞれ設定）。クリエイティブでも尺区分が未判定の間は、ひとまず定型の単価を適用する。
function checkRateKeyForReel(r) {
  const format = r.videoFormat || "fixed";
  if (format === "shortdrama") return "checkRateShortDrama";
  if (format === "creative" && r.creativeTier) return "checkRate" + r.creativeTier;
  return "checkRate";
}
// スタッフ実績・報酬単価設定の一覧で、③チェックの行がどの区分（定型／A/B/Cクリエイティブ／ショートドラマ）の単価が適用されているかを表示するためのラベル
function reelCheckCategoryLabel(r) {
  const format = r.videoFormat || "fixed";
  if (format === "shortdrama") return "ショートドラマ";
  if (format !== "creative") return "定型";
  if (!r.creativeTier) return "クリエイティブ（尺区分未判定）";
  return CREATIVE_TIER_OPTIONS.find(t => t.key === r.creativeTier)?.label || `${r.creativeTier}クリエイティブ`;
}
const STAFF_TASK_STAGES = [
  { key: "cut", label: "①カット", rateKey: "cutRate", projectRateKey: "cutUnitPay", roleGetter: r => r.cutEditorId || "", test: r => !!r.cutDone, monthOf: (r, calendarEvents) => stageMonthFromSchedule(r, "cut", calendarEvents) },
  { key: "draft", label: "②初稿", rateKey: "draftRate", projectRateKey: "draftUnitPay", roleGetter: r => r.draftAssigneeId || "", test: r => !!r.draftDone, monthOf: (r, calendarEvents) => stageMonthFromSchedule(r, "draft", calendarEvents) },
  { key: "check", label: "③チェック", rateKey: checkRateKeyForReel, projectRateKey: "checkUnitPay", roleGetter: r => r.editorSecondaryId || "", test: r => !!r.checkSubmitted, monthOf: (r, calendarEvents) => stageMonthFromSchedule(r, "check", calendarEvents) },
  { key: "post", label: "④投稿", rateKey: "postRate", roleGetter: r => r.postAssigneeId || "", test: r => r.completedStages >= 5, monthOf: (r) => (r.postedDate ? r.postedDate.slice(0, 7) : (r.yearMonth || "")) },
];
// stage.rateKey は通常は固定の文字列だが、③チェックのように案件の内容（定型／クリエイティブA/B/C）によって
// 参照すべき単価項目が変わる場合は関数にしているため、どちらであっても実際のキー名を取り出せるようにする
function resolveStageRateKey(stage, r) {
  return typeof stage.rateKey === "function" ? stage.rateKey(r) : stage.rateKey;
}
// 経理管理を担当区分（ディレクター／動画編集者／撮影者／SNS運用担当）ごとのタブに分けるための、区分別の対象工程一覧
// ・動画編集者：①②のみ（③チェックの実績は編集者の項目には計上しない）
// ・ディレクター：③チェックのみ
// ・SNS運用担当：④投稿のみ（報酬は発生しない）
const EDITOR_STAGES = STAFF_TASK_STAGES.filter(s => ["cut", "draft"].includes(s.key));
const DIRECTOR_STAGES = STAFF_TASK_STAGES.filter(s => s.key === "check");
const SNS_STAGES = STAFF_TASK_STAGES.filter(s => s.key === "post");
// 経理管理の報酬集計で実際に使う工程（報酬が発生するのは撮影・①カット・②初稿・③チェックのみで、
// ④投稿には報酬が発生しないため、経理管理の自動集計・PDF出力からは除外する）
const PAID_DIRECTOR_STAGES = DIRECTOR_STAGES;
const PAID_SNS_STAGES = [];
const emptyPayRate = (ym) => ({
  yearMonth: ym,
  cutRate: "", draftRate: "",
  checkRate: "", checkRateA: "", checkRateB: "", checkRateC: "", checkRateShortDrama: "", directorHourlyRate: "",
  shootRate: "", shootProjectRate: "",
  postRate: "",
});

// 通知設定（現状は「③チェック待ちになった時の通知メール宛先」のみ）。id は固定で "default" の1行だけを使う
const emptyNotificationSettings = () => ({ id: "default", checkNotifyEmails: [] });

// 経理管理・自分の実績ページの「対象月」選択肢一覧。動画制作管理の登録月だけでなく、スケジュールの着手日・完了日や
// 手入力ログの日付から実績が計上され得る月もすべて含める（登録した月と実際に作業した月がずれても対象月として選べるようにするため）
// logSets には { logs, dateKey } の形で、時給ログ・手入力案件ログなど日付を持つ配列をまとめて渡す
function collectPerformanceMonthOptions(reels, calendarEvents, logSets) {
  const set = new Set();
  (reels || []).forEach(r => {
    if (r.yearMonth) set.add(r.yearMonth);
    STAFF_TASK_STAGES.forEach(stage => {
      const m = stage.monthOf(r, calendarEvents);
      if (m) set.add(m);
    });
    if (r.assignedStaffId) {
      const m = shootMonthFromSchedule(r, r.assignedStaffId, calendarEvents);
      if (m) set.add(m);
    }
  });
  (logSets || []).forEach(({ logs, dateKey }) => {
    (logs || []).forEach(l => { const m = (dateKey && l[dateKey]) ? l[dateKey].slice(0, 7) : l.yearMonth; if (m) set.add(m); });
  });
  return [...set].sort().reverse();
}

// スタッフ実績集計のロジック（経理管理ページ・自分の実績ページで共通利用する）
// 工数は使わず、対象の工程を1件完了するごとに、その月に設定された単価をそのまま加算する
// reels は月で絞り込まず全件渡し、各工程の実績月（monthOf）が対象月（effectiveMonth）と一致するものだけを集計する
function computeStaffSummaries(reels, clients, users, rate, stagesToShow, staffFilter, calendarEvents, effectiveMonth) {
  const staffSummaries = {};
  const ensure = (u) => {
    if (!staffSummaries[u.id]) staffSummaries[u.id] = { user: u, byStage: {}, totalAmount: 0 };
    return staffSummaries[u.id];
  };
  reels.forEach(r => {
    const c = clients.find(x => x.id === r.clientId);
    stagesToShow.forEach(stage => {
      if (!stage.test(r)) return;
      if (stage.monthOf(r, calendarEvents) !== effectiveMonth) return;
      const staffId = stage.roleGetter(r);
      if (!staffId || (staffFilter && staffId !== staffFilter)) return;
      const u = users.find(x => x.id === staffId);
      if (!u) return;
      const summary = ensure(u);
      if (!summary.byStage[stage.key]) summary.byStage[stage.key] = { label: stage.label, hasRate: !!stage.rateKey, count: 0, amount: 0, items: [] };
      // この案件専用に単価が指定されていれば（統括管理者が経理管理ページで案件ごとに個別設定）それを優先し、
      // 未入力の場合はその月に設定された単価をそのまま使う（動画編集①②のみ案件別の単価指定に対応）
      const projectRaw = stage.projectRateKey ? r[stage.projectRateKey] : "";
      const hasProjectOverride = projectRaw !== undefined && projectRaw !== null && String(projectRaw).trim() !== "";
      const resolvedRateKey = resolveStageRateKey(stage, r);
      const amount = hasProjectOverride ? (parseFloat(projectRaw) || 0) : (resolvedRateKey ? (parseFloat(rate[resolvedRateKey]) || 0) : 0);
      summary.byStage[stage.key].count += 1;
      summary.byStage[stage.key].amount += amount;
      summary.byStage[stage.key].items.push({
        reelId: r.id, stageKey: stage.key, projectRateKey: stage.projectRateKey || null, clientId: r.clientId || "",
        client: c?.companyName || "（クライアント不明）", theme: r.theme || "テーマ未設定",
        stageLabel: stage.key === "check" ? `${stage.label}（${reelCheckCategoryLabel(r)}）` : stage.label,
        amount, unitPayRaw: hasProjectOverride ? String(projectRaw) : "", hasOverride: hasProjectOverride,
      });
      summary.totalAmount += amount;
    });
  });
  return Object.values(staffSummaries).sort((a, b) => (a.user.name || "").localeCompare(b.user.name || "", "ja"));
}

// 経理管理の「報酬単価設定」ページで使う一覧。動画編集（①②）に加えて、③チェックも対象に含める。
// 特定の月だけに絞らず、動画制作管理に登録されている全案件を対象にする
// （ページ側で月・クライアント・担当者で自由に絞り込めるようにするため）。各案件の「登録月」に対応する
// payRatesの設定を、単価未入力時の既定値として参照する。
const RATE_SETTING_STAGES = STAFF_TASK_STAGES.filter(s => ["cut", "draft", "check"].includes(s.key));
function buildRateSettingItems(reels, clients, users, payRates) {
  const items = [];
  (reels || []).forEach(r => {
    const c = clients.find(x => x.id === r.clientId);
    const ym = r.yearMonth || "";
    const rate = payRates.find(p => p.yearMonth === ym) || emptyPayRate(ym);
    RATE_SETTING_STAGES.forEach(stage => {
      const staffId = stage.roleGetter(r);
      const done = stage.test(r);
      // AI社員が担当した工程は報酬が発生しないため、単価設定の対象から除外する
      if (staffId === AI_STAFF_ID) return;
      const u = users.find(x => x.id === staffId);
      const raw = r[stage.projectRateKey];
      const hasOverride = raw !== undefined && raw !== null && String(raw).trim() !== "";
      const resolvedRateKey = resolveStageRateKey(stage, r);
      items.push({
        reelId: r.id, yearMonth: ym, stageKey: stage.key, projectRateKey: stage.projectRateKey, clientId: r.clientId || "",
        client: c?.companyName || "（クライアント不明）", theme: r.theme || "テーマ未設定",
        stageLabel: stage.key === "check" ? `${stage.label}（${reelCheckCategoryLabel(r)}）` : stage.label,
        userId: staffId, userName: u ? u.name : "未アサイン",
        unitPayRaw: hasOverride ? String(raw) : "",
        amount: hasOverride ? (parseFloat(raw) || 0) : (parseFloat(rate[resolvedRateKey]) || 0),
        done,
      });
    });
  });
  return items;
}

// 撮影担当への報酬は、①案件別の1件あたりの報酬（動画製作管理の「撮影単価」、または未入力なら「撮影時間×撮影単価（時給）」で自動算出）と、
// ②撮影日別の時給×稼働時間（経理管理で手動入力するログ）の2種類を合算して計算する
const emptyShootLog = (staffId, ym) => ({ id: uid("shootlog"), staffId, yearMonth: ym, shootDate: "", hours: "", hourlyRate: "", note: "" });

// reels は月で絞り込まず全件渡す。①案件別報酬は撮影のスケジュール（予定表）の着手日・完了日を基準に対象月を判定し、
// ②手入力ログは登録された撮影日（未入力ならログ作成時の年月）を基準に対象月を判定する
function computeShootSummaries(reels, clients, shooterUsers, rate, shootStaffFilter, shootLogs, effectiveMonth, calendarEvents) {
  return shooterUsers
    .filter(u => !shootStaffFilter || u.id === shootStaffFilter)
    .map(u => {
      const projectItems = reels
        .filter(r => r.completedStages >= 1 && r.assignedStaffId === u.id)
        .filter(r => shootMonthFromSchedule(r, u.id, calendarEvents) === effectiveMonth)
        .map(r => {
          const unitPay = parseFloat(r.shootUnitPay) || 0;
          // 金額の優先順位：①この案件専用に入力された撮影単価（経理管理で直接編集） → ②月の撮影単価（1件あたり・既定値）
          const amount = unitPay > 0 ? unitPay : (parseFloat(rate.shootProjectRate) || 0);
          return {
            reelId: r.id,
            client: clients.find(c => c.id === r.clientId)?.companyName || "（クライアント不明）",
            theme: r.theme || "テーマ未設定",
            unitPay, unitPayRaw: r.shootUnitPay || "", amount,
          };
        });
      const projectTotal = projectItems.reduce((sum, it) => sum + it.amount, 0);
      const logItems = (shootLogs || []).filter(l => l.staffId === u.id && (l.shootDate ? l.shootDate.slice(0, 7) : l.yearMonth) === effectiveMonth);
      const logItemsWithAmount = logItems.map(l => ({ ...l, amount: (parseFloat(l.hours) || 0) * (parseFloat(l.hourlyRate) || 0) }));
      const logTotal = logItemsWithAmount.reduce((sum, l) => sum + l.amount, 0);
      return { user: u, projectItems, projectTotal, logItems: logItemsWithAmount, logTotal, amount: projectTotal + logTotal };
    })
    .filter(s => s.projectItems.length > 0 || s.logItems.length > 0);
}

// ディレクターの手入力実績（日付・時給×稼働時間・内訳）のロジック。③チェック等の自動集計とは別に、経理管理で手動登録する
const emptyDirectorLog = (staffId, ym) => ({ id: uid("directorlog"), staffId, yearMonth: ym, workDate: "", hours: "", hourlyRate: "", note: "" });

// staffId・日付を持つ手入力ログ（撮影の時給ログ・ディレクターの時給ログ等）を、対象月・対象スタッフで集計する汎用ロジック
// dateKey に日付項目名（shootDate・workDateなど）を渡すと、その日付を基準に対象月を判定する（未入力ならログ作成時のyearMonthにフォールバック）
function computeLogSummaries(targetUsers, logs, effectiveMonth, staffFilter, dateKey) {
  return targetUsers
    .filter(u => !staffFilter || u.id === staffFilter)
    .map(u => {
      const items = (logs || [])
        .filter(l => l.staffId === u.id && ((dateKey && l[dateKey] ? l[dateKey].slice(0, 7) : l.yearMonth)) === effectiveMonth)
        .map(l => ({ ...l, amount: (parseFloat(l.hours) || 0) * (parseFloat(l.hourlyRate) || 0) }));
      const total = items.reduce((sum, l) => sum + l.amount, 0);
      return { user: u, items, total };
    });
}

// 動画編集者・SNS運用担当の手入力実績（日付・時給×稼働時間・内訳）。ディレクター・撮影担当と同じ形で、経理管理・自分の実績それぞれで手動登録する
const emptyEditorLog = (staffId, ym) => ({ id: uid("editorlog"), staffId, yearMonth: ym, workDate: "", hours: "", hourlyRate: "", note: "" });
const emptySnsLog = (staffId, ym) => ({ id: uid("snslog"), staffId, yearMonth: ym, workDate: "", hours: "", hourlyRate: "", note: "" });

// 動画制作管理に登録されていない「その他の案件」を、担当区分（ディレクター／動画編集者／撮影担当／SNS運用担当）ごとに
// 案件名×単価で手入力計上するためのログ。category は "director"|"editor"|"shooter"|"sns" のいずれか
const emptyManualProjectLog = (staffId, category, ym) => ({ id: uid("projectlog"), staffId, category, yearMonth: ym, workDate: "", clientName: "", unitPay: "", note: "" });

// staffId・categoryを持つ手入力案件ログを、対象月・対象スタッフ・対象区分で集計する（時給ではなく単価をそのまま計上する）
function computeManualProjectSummaries(targetUsers, logs, category, effectiveMonth, staffFilter) {
  return targetUsers
    .filter(u => !staffFilter || u.id === staffFilter)
    .map(u => {
      const items = (logs || [])
        .filter(l => l.staffId === u.id && l.category === category && (l.workDate ? l.workDate.slice(0, 7) : l.yearMonth) === effectiveMonth)
        .map(l => ({ ...l, amount: parseFloat(l.unitPay) || 0 }));
      const total = items.reduce((sum, l) => sum + l.amount, 0);
      return { user: u, items, total };
    });
}

// 時給×稼働時間の手入力ログの一覧表示・編集UI（ディレクター・動画編集者・撮影担当・SNS運用担当で共通利用する）
// editable=false の場合は編集不可（閲覧のみ）で表示する。dateKey は日付項目名（撮影ログのみ shootDate、それ以外は workDate）
function HourlyLogEditor({ items, total, onAdd, onUpdate, onDelete, editable, dateKey = "workDate" }) {
  return (
    <div className="mb-2">
      <div className="flex items-center justify-between mb-1">
        <p className="text-[11px] font-semibold" style={{ color: "#8B897F" }}>時給稼働の手入力ログ（小計 ¥{Math.round(total).toLocaleString()}）</p>
        {editable && (
          <button type="button" onClick={onAdd} className="text-[11px] font-semibold px-2 py-1 rounded-lg border flex items-center gap-1" style={{ borderColor: "#DEDACD" }}>
            <Plus size={12} /> 追加
          </button>
        )}
      </div>
      {items.length === 0 && <p className="text-[11px]" style={{ color: "#A9A79C" }}>登録された時給ログはありません。</p>}
      {items.length > 0 && (
        <div className="space-y-1">
          {items.map(l => (
            <div key={l.id} className="flex items-center gap-1.5 text-xs px-2 py-1.5 rounded-lg flex-wrap" style={{ background: "#fff", border: "1px solid #EFEDE4" }}>
              {editable ? (
                <>
                  <TextInput type="date" value={l[dateKey] || ""} onChange={e => onUpdate(l.id, { [dateKey]: e.target.value })} style={{ width: 130 }} />
                  <TextInput type="number" step="0.1" value={l.hours || ""} onChange={e => onUpdate(l.id, { hours: e.target.value })} placeholder="時間" style={{ width: 70 }} />
                  <span style={{ color: "#8B897F" }}>時間 ×¥</span>
                  <TextInput type="number" value={l.hourlyRate || ""} onChange={e => onUpdate(l.id, { hourlyRate: e.target.value })} placeholder="時給" style={{ width: 80 }} />
                  <TextInput value={l.note || ""} onChange={e => onUpdate(l.id, { note: e.target.value })} placeholder="メモ（任意）" style={{ flex: "1 1 200px", minWidth: 200 }} />
                  <span className="font-semibold shrink-0" style={{ color: "#8B897F" }}>¥{Math.round(l.amount).toLocaleString()}</span>
                  <ConfirmButton onConfirm={() => onDelete(l.id)} className="ml-auto shrink-0" style={{ color: "#D6248A" }}><Trash2 size={13} /></ConfirmButton>
                </>
              ) : (
                <>
                  <span>{l[dateKey] || "-"}　{l.hours || 0}時間×¥{(parseFloat(l.hourlyRate) || 0).toLocaleString()}{l.note ? `　${l.note}` : ""}</span>
                  <span className="font-semibold shrink-0 ml-auto" style={{ color: "#8B897F" }}>¥{Math.round(l.amount).toLocaleString()}</span>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// 「動画制作管理に登録されていないその他の案件」を、案件名×単価で手入力計上するための一覧表示・編集UI
// （経理管理・自分の実績で共通利用。ディレクター・動画編集者・撮影担当・SNS運用担当のいずれの区分でも使う）
function ManualProjectLogEditor({ items, total, onAdd, onUpdate, onDelete, editable }) {
  return (
    <div className="mb-2">
      <div className="flex items-center justify-between mb-1">
        <p className="text-[11px] font-semibold" style={{ color: "#8B897F" }}>手入力のその他案件（案件×単価・小計 ¥{Math.round(total).toLocaleString()}）</p>
        {editable && (
          <button type="button" onClick={onAdd} className="text-[11px] font-semibold px-2 py-1 rounded-lg border flex items-center gap-1" style={{ borderColor: "#DEDACD" }}>
            <Plus size={12} /> 追加
          </button>
        )}
      </div>
      {items.length === 0 && <p className="text-[11px]" style={{ color: "#A9A79C" }}>登録された手入力案件はありません。</p>}
      {items.length > 0 && (
        <div className="space-y-1">
          {items.map(l => (
            <div key={l.id} className="flex items-center gap-1.5 text-xs px-2 py-1.5 rounded-lg flex-wrap" style={{ background: "#fff", border: "1px solid #EFEDE4" }}>
              {editable ? (
                <>
                  <TextInput type="date" value={l.workDate || ""} onChange={e => onUpdate(l.id, { workDate: e.target.value })} style={{ width: 130 }} />
                  <TextInput value={l.clientName || ""} onChange={e => onUpdate(l.id, { clientName: e.target.value })} placeholder="案件名・クライアント名" style={{ flex: "1 1 160px", minWidth: 140 }} />
                  <span style={{ color: "#8B897F" }}>¥</span>
                  <TextInput type="number" value={l.unitPay || ""} onChange={e => onUpdate(l.id, { unitPay: e.target.value })} placeholder="単価" style={{ width: 100 }} />
                  <TextInput value={l.note || ""} onChange={e => onUpdate(l.id, { note: e.target.value })} placeholder="メモ（任意）" style={{ flex: "1 1 200px", minWidth: 200 }} />
                  <span className="font-semibold shrink-0" style={{ color: "#8B897F" }}>¥{Math.round(l.amount).toLocaleString()}</span>
                  <ConfirmButton onConfirm={() => onDelete(l.id)} className="ml-auto shrink-0" style={{ color: "#D6248A" }}><Trash2 size={13} /></ConfirmButton>
                </>
              ) : (
                <>
                  <span>{l.workDate || "-"}　{l.clientName || "（案件名未入力）"}{l.note ? `　${l.note}` : ""}</span>
                  <span className="font-semibold shrink-0 ml-auto" style={{ color: "#8B897F" }}>¥{Math.round(l.amount).toLocaleString()}</span>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// 手入力のその他案件（案件×単価）ログのPDF用テーブル（経理管理・自分の実績で共通利用）
function renderProjectLogTableForPdf(items) {
  if (!items || items.length === 0) return null;
  return (
    <table>
      <thead><tr><th>日付</th><th>案件名</th><th>メモ</th><th>金額</th></tr></thead>
      <tbody>
        {items.map((l, i) => (
          <tr key={i}><td>{l.workDate || "-"}</td><td>{l.clientName || "-"}</td><td>{l.note || "-"}</td><td>¥{Math.round(l.amount).toLocaleString()}</td></tr>
        ))}
      </tbody>
    </table>
  );
}
// 時給×稼働時間の手入力ログのPDF用テーブル（経理管理・自分の実績で共通利用）
function renderHourlyLogTableForPdf(items, dateKey = "workDate", dateLabel = "日付") {
  if (!items || items.length === 0) return null;
  return (
    <table>
      <thead><tr><th>{dateLabel}</th><th>時間</th><th>時給</th><th>内訳</th><th>金額</th></tr></thead>
      <tbody>
        {items.map((l, i) => (
          <tr key={i}><td>{l[dateKey] || "-"}</td><td>{l.hours || 0}時間</td><td>¥{(parseFloat(l.hourlyRate) || 0).toLocaleString()}</td><td>{l.note || "-"}</td><td>¥{Math.round(l.amount).toLocaleString()}</td></tr>
        ))}
      </tbody>
    </table>
  );
}

// カタカナをひらがなに変換（読み仮名の比較を統一するため）
function toHiragana(s) {
  return String(s || "").replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}
const stripHonorific = (s) => String(s || "").replace(/\s+/g, "").replace(/(さん|くん|君|ちゃん|様|さま|先生)$/u, "");
// 簡易レーベンシュタイン距離（読み仮名の表記ゆれ・聞き取り誤りを許容するため）
function editDistance(a, b) {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}
function similarity(a, b) {
  if (!a || !b) return 0;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - editDistance(a, b) / maxLen;
}
// 音声入力で読み取った名前（漢字が誤変換されている可能性がある）から、登録スタッフを探す。
// 読み仮名（reading）が近いスタッフを優先し、見つからなければ漢字の名前の類似度で判定する。
function findUserByName(name, list, reading) {
  const kanjiRaw = stripHonorificSafe(name);
  const kanji = kanjiRaw ? toHiragana(kanjiRaw) : "";
  const readingNorm = reading ? toHiragana(stripHonorific(reading)) : "";
  if (!kanji && !readingNorm) return null;

  // 1. 完全一致（漢字 or よみがな）
  const exact = list.find(u => (u.name && stripHonorific(u.name) === kanjiRaw) || (u.reading && toHiragana(stripHonorific(u.reading)) === readingNorm && readingNorm));
  if (exact) return exact;

  // 2. 部分一致（漢字の名前に含まれる/含む）
  if (kanjiRaw) {
    const partial = list.find(u => u.name && (stripHonorific(u.name).includes(kanjiRaw) || kanjiRaw.includes(stripHonorific(u.name))));
    if (partial) return partial;
  }

  // 3. よみがなの類似度（誤変換・聞き取りミスを許容）
  let best = null, bestScore = 0;
  list.forEach(u => {
    if (u.reading) {
      const uReading = toHiragana(stripHonorific(u.reading));
      const score = readingNorm ? similarity(readingNorm, uReading) : 0;
      if (score > bestScore) { bestScore = score; best = u; }
    }
    // 読み仮名が未登録のスタッフも、名前をひらがな変換前提で緩く比較（完全な代替にはならないが保険として）
    if (u.name) {
      const uNameNorm = toHiragana(stripHonorific(u.name));
      const score2 = kanji ? similarity(kanji, uNameNorm) : 0;
      if (score2 > bestScore) { bestScore = score2; best = u; }
    }
  });
  return bestScore >= 0.6 ? best : null;
}
function stripHonorificSafe(name) {
  if (!name) return "";
  return stripHonorific(String(name).trim());
}
// 音声入力の解析結果（AIが抽出した名前・日付など）を、実際のreelのフィールド（担当者IDなど）に変換する
function mapVoiceFieldsToReelPatch(fields, { shooters, editors }) {
  const patch = {};
  ["theme", "editInstructions", "script", "memo", "deadline", "postPlanDate"].forEach(k => {
    if (fields[k]) patch[k] = fields[k];
  });
  if (fields.shooterName) {
    const u = findUserByName(fields.shooterName, shooters, fields.shooterNameReading);
    if (u) patch.assignedStaffId = u.id;
  }
  if (fields.editorName) {
    const u = findUserByName(fields.editorName, editors, fields.editorNameReading);
    if (u) { patch.cutEditorId = u.id; patch.draftAssigneeId = u.id; }
  } else if (fields.editorAssignments) {
    const roleMap = { cut: "cutEditorId", draft: "draftAssigneeId" };
    Object.entries(fields.editorAssignments).forEach(([stage, name]) => {
      const key = roleMap[stage];
      if (key) {
        const reading = fields.editorAssignmentsReading && fields.editorAssignmentsReading[stage];
        const u = findUserByName(name, editors, reading);
        if (u) patch[key] = u.id;
      }
    });
  }
  return patch;
}
// ①②を順番通りにしか完了チェックできないようにする（かつ担当者が割り当てられていないとチェックできない）
const canToggleCutDone = (reel) => !!reel.cutEditorId;
const canToggleDraftDone = (reel) => !!reel.draftAssigneeId && !!reel.cutDone;
// ③チェックを合格にできるのは、①カット・②初稿がどちらも完了している場合のみ
// クリエイティブの場合は、③チェック完了時点でディレクターが尺区分（A/B/C）を判定・設定済みであることを提出条件に加える
const canSubmitCheck = (reel) => !!reel.cutDone && !!reel.draftDone && !!reel.editorSecondaryId && ((reel.videoFormat || "fixed") !== "creative" || !!reel.creativeTier);

// カレンダーの投稿予定表示用：どの工程まで進んでいるかを判定し、色とラベルを返す
const POST_DEADLINE_STAGES = [
  { key: "cut", label: "①カット待ち", color: "#D6248A", test: r => !r.cutDone },
  { key: "draft", label: "②初稿作成中", color: "#F6934B", test: r => r.cutDone && !r.draftDone },
  { key: "check", label: "③チェック待ち", color: "#6B3FA0", test: r => r.cutDone && r.draftDone && !r.checkSubmitted },
  { key: "clientcheck", label: "クライアントの確認待ち", color: "#0E6B57", test: r => r.checkSubmitted && !r.clientConfirmed },
  { key: "post", label: "④投稿待ち", color: "#0E90B8", test: r => !!r.clientConfirmed },
];
const postDeadlineStage = (r) => POST_DEADLINE_STAGES.find(s => s.test(r)) || POST_DEADLINE_STAGES[0];

const CONTRACT_TYPES = ["正社員", "業務委託", "アルバイト", "その他"];
const WORK_STATUSES = ["稼働中", "休止中", "退職"];
const workStatusTone = { "稼働中": "teal", "休止中": "amber", "退職": "gray" };

const roleLabel = (k) => ROLES.find(r => r.key === k)?.label || k;
const roleLabels = (roles) => (roles && roles.length ? roles.map(roleLabel).join("・") : "未設定");

function emptyUser() {
  return {
    id: uid("user"), name: "", reading: "", roles: ["shooter"],
    email: "", phone: "", joinDate: "", contractType: "業務委託",
    skills: "", availability: "", bankAccount: "",
    workStatus: "稼働中", notes: "", withdrawn: false, createdAt: new Date().toISOString(),
  };
}

// 過去バージョン（role が単一文字列だったころ）のデータを roles 配列に変換する
// 旧・6段階パイプライン（撮影/編集指示/編集/修正チェック/キャプション/投稿）から
// 新・5段階パイプライン（撮影完了/編集指示/編集中/編集完了/投稿完了）へ、進捗値を一度だけ変換する
function normalizeReel(r) {
  if (!r) return r;
  if (r.stageVersion === 2) return r;
  const raw = r.completedStages || 0;
  const migrated = raw <= 4 ? raw : raw - 1;
  return { ...r, completedStages: migrated, stageVersion: 2 };
}

// 動画1本の編集予定日を、カレンダー上の「その動画専用の編集イベント」と同期する
// （カレンダー側で複数動画をまとめて登録したイベントとは別に、1動画=1イベントで自動管理する）
function syncReelEditCalendar(setCalendarEvents, reelId, startDate, endDate, staffId, startTime, endTime) {
  if (!setCalendarEvents) return;
  setCalendarEvents(prev => {
    const existing = prev.find(e => e.type === "edit" && e.reelIds && e.reelIds.length === 1 && e.reelIds[0] === reelId);
    if (!startDate) {
      return existing ? prev.filter(e => e.id !== existing.id) : prev;
    }
    const end = endDate || startDate;
    if (existing) {
      return prev.map(e => e.id === existing.id ? { ...e, startDate, endDate: end, staffId: staffId || e.staffId, startTime: startTime ?? e.startTime, endTime: endTime ?? e.endTime } : e);
    }
    return [...prev, { id: uid("event"), type: "edit", reelIds: [reelId], staffId: staffId || "", startDate, endDate: end, startTime: startTime || "", endTime: endTime || "", note: "", createdAt: new Date().toISOString() }];
  });
}

// 工程（①カット・②初稿・③チェック）ごとに個別のカレンダー予定を登録・更新する
function syncRoleCalendar(setCalendarEvents, reelId, editTask, staffId, startDate, endDate, startTime, endTime) {
  if (!setCalendarEvents) return;
  setCalendarEvents(prev => {
    const existing = prev.find(e => e.type === "edit" && e.editTask === editTask && e.reelIds && e.reelIds.length === 1 && e.reelIds[0] === reelId);
    if (!startDate) {
      return existing ? prev.filter(e => e.id !== existing.id) : prev;
    }
    const end = endDate || startDate;
    if (existing) {
      return prev.map(e => e.id === existing.id ? { ...e, startDate, endDate: end, staffId: staffId || e.staffId, startTime: startTime || "", endTime: endTime || "" } : e);
    }
    return [...prev, { id: uid("event"), type: "edit", editTask, reelIds: [reelId], staffId: staffId || "", startDate, endDate: end, startTime: startTime || "", endTime: endTime || "", note: "", createdAt: new Date().toISOString() }];
  });
}

function uid(prefix) {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return prefix + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function currentYearMonth() {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}

function monthLabel(ym) {
  if (!ym) return "";
  const [y, m] = ym.split("-");
  return `${y}年${parseInt(m)}月`;
}

// DateオブジェクトをYYYY-MM-DD形式に変換する（ローカルの暦日のまま）。
// toISOString()はUTCに変換してしまうため、日本時間など UTC+の環境では日付が1日ズレることがある。
// 「カレンダー上のこの日」を文字列化したい場合は、必ずこちらを使う。
function toLocalDateStr(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

async function callApi(path, payload) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.error || "AI応答の取得に失敗しました");
  return data.text;
}

const emptyClient = () => ({
  id: uid("client"),
  companyName: "", ceoName: "", address: "", website: "",
  instagram: { url: "", id: "", password: "" },
  tiktok: { url: "", id: "", password: "" },
  youtube: { url: "", id: "" },
  hashtag1: "", hashtag2: "", hashtag3: "",
  business: "", appeal: "", castInfo: "", plan: "", monthlyCount: 4, shortTermCount: "",
  contractStatus: "active",
  contractEndDate: "", postDays: [],
  setupTasks: { profile: "pending", highlight: "pending", line: "pending", lp: "pending" },
  notes: "", createdAt: new Date().toISOString(),
});

const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
const CONTRACT_STATUS_OPTIONS = [
  { key: "active", label: "契約中", tone: "teal" },
  { key: "paused", label: "停止中", tone: "amber" },
  { key: "cancelled", label: "解約中", tone: "red" },
];
const SETUP_TASK_FIELDS = [
  { key: "profile", label: "インスタプロフィール作成" },
  { key: "highlight", label: "ハイライト作成" },
  { key: "line", label: "公式LINE作成" },
  { key: "lp", label: "LP作成" },
];
const getSetupTasks = (c) => ({ profile: "pending", highlight: "pending", line: "pending", lp: "pending", ...(c.setupTasks || {}) });

const CHECKLIST_ITEMS = [
  { key: "c1", label: "カットの間が空きすぎず、詰まりすぎずテンポがある" },
  { key: "c2", label: "テロップの位置は統一感、意図がある" },
  { key: "c3", label: "テロップはセーフマージン内に収まっている" },
  { key: "c4", label: "テロップの色はクライアントのアカウントの雰囲気に合っている" },
  { key: "c5", label: "テロップと効果音のタイミングにズレがなく表示タイミングもいい" },
  { key: "c6", label: "テロップ、効果音共に単調になっていない" },
  { key: "c7", label: "冒頭フックは動画全体の惹きつけられる場面等が使われている" },
  { key: "c8", label: "動画の途中で離脱ポイントがほとんどない" },
];
const emptyChecklist = () => ({ c1: false, c2: false, c3: false, c4: false, c5: false, c6: false, c7: false, c8: false, memo: "" });

const emptyReel = (clientId, ym) => ({
  id: uid("reel"), clientId, yearMonth: ym,
  assignedStaffId: "", shootUnitPay: "",
  cutUnitPay: "", draftUnitPay: "", checkUnitPay: "",
  rush: false,
  // 動画タイプ：定型／クリエイティブ（登録時点で設定）。クリエイティブの尺区分（A/B/C）は③チェック完了時にディレクターが設定する
  videoFormat: "fixed", creativeTier: "",
  cutEditorId: "", draftAssigneeId: "", editorSecondaryId: "",
  cutDone: false, draftDone: false,
  editStartDate: "", editEndDate: "", deadline: "", postPlanDate: "",
  cutComment: "", draftComment: "", checkComment: "",
  checklist: emptyChecklist(), checkSubmitted: false, checkSubmittedAt: null,
  theme: "", script: "", editInstructions: "", driveUrl: "", referenceVideoUrl: "", finalVideoUrl: "",
  transcript: "", memo: "", caption: "", captionInstruction: "",
  postAssigneeId: "",
  clientConfirmed: false, clientConfirmedAt: null,
  postScheduled: false, postScheduledAt: null,
  captionHistory: [], trendSearches: [],
  completedStages: 0, stageVersion: 2, postedDate: "",
  instagramUrl: "", instagramViews: "", instagramLikes: "",
  tiktokUrl: "", tiktokViews: "", tiktokLikes: "",
  youtubeUrl: "", youtubeViews: "", youtubeLikes: "",
  createdAt: new Date().toISOString(),
});

function duplicateReel(reel, clientId, ym) {
  return {
    ...emptyReel(clientId ?? reel.clientId, ym ?? reel.yearMonth),
    assignedStaffId: reel.assignedStaffId,
    theme: reel.theme, script: reel.script, editInstructions: reel.editInstructions, driveUrl: "",
    memo: reel.memo,
    videoFormat: reel.videoFormat || "fixed",
  };
}

const emptyFinance = (clientId) => ({
  clientId, contractStart: "", contractEnd: "", monthlyFee: "", contractFee: "",
  billingDates: {}, paidMonths: [], notes: "",
});

// 4月始まり・3月終わりの会計年度の12ヶ月分（YYYY-MM）を返す
function getFiscalYearMonths(baseDate = new Date()) {
  const y = baseDate.getFullYear();
  const startYear = baseDate.getMonth() >= 3 ? y : y - 1;
  const months = [];
  for (let i = 0; i < 12; i++) {
    const d = new Date(startYear, 3 + i, 1);
    months.push(d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"));
  }
  return months;
}

// 契約開始日〜契約終了日の月一覧（YYYY-MM）。契約期間が未設定の場合は会計年度（4月〜翌3月）を返す
function getContractMonths(f) {
  if (!f?.contractStart || !f?.contractEnd) return getFiscalYearMonths();
  const start = new Date(f.contractStart);
  const end = new Date(f.contractEnd);
  if (isNaN(start) || isNaN(end) || end < start) return getFiscalYearMonths();
  const months = [];
  let d = new Date(start.getFullYear(), start.getMonth(), 1);
  const endD = new Date(end.getFullYear(), end.getMonth(), 1);
  while (d <= endD && months.length < 240) {
    months.push(d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"));
    d = new Date(d.getFullYear(), d.getMonth() + 1, 1);
  }
  return months;
}

// 月額料金が未入力で契約料金が入力されている場合は、契約料金を12ヶ月で割った金額を使う
function effectiveMonthlyFee(f) {
  const monthly = parseFloat(f?.monthlyFee);
  if (monthly > 0) return monthly;
  const contractFee = parseFloat(f?.contractFee);
  if (contractFee > 0) return contractFee / 12;
  return 0;
}


function VoiceInputButton({ onResult, disabled, title }) {
  const [recording, setRecording] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const recognitionRef = useRef(null);
  const voiceSupported = typeof window !== "undefined" && (window.SpeechRecognition || window.webkitSpeechRecognition);

  const cleanupAndApply = async (rawText) => {
    setCleaning(true);
    try {
      const res = await fetch("/api/voice-clean", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: rawText }),
      });
      const data = await res.json();
      onResult(!res.ok || data.error ? rawText : (data.text || rawText));
    } catch (e) {
      onResult(rawText);
    } finally {
      setCleaning(false);
    }
  };

  const toggle = () => {
    if (disabled || cleaning) return;
    if (recording) {
      recognitionRef.current?.stop();
      return;
    }
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) return;
    const recognition = new SpeechRecognition();
    recognition.lang = "ja-JP";
    recognition.continuous = true;
    recognition.interimResults = false;
    let finalText = "";
    recognition.onresult = (event) => {
      let text = "";
      for (let i = 0; i < event.results.length; i++) text += event.results[i][0].transcript;
      finalText = text;
    };
    recognition.onend = () => {
      setRecording(false);
      if (finalText.trim()) cleanupAndApply(finalText.trim());
    };
    recognition.onerror = () => setRecording(false);
    recognitionRef.current = recognition;
    recognition.start();
    setRecording(true);
  };

  if (!voiceSupported) return null;
  return (
    <button
      type="button"
      onClick={toggle}
      disabled={disabled || cleaning}
      title={title || (recording ? "録音を停止" : cleaning ? "添削中..." : "音声入力（自動で誤字脱字を添削します）")}
      className="shrink-0 flex items-center justify-center rounded-lg disabled:opacity-40"
      style={{ width: 28, height: 28, background: recording ? "#A32D2D" : "#F4F2EA", color: recording ? "#fff" : "#5F5E5A" }}
    >
      {cleaning ? <Loader2 size={13} className="animate-spin" /> : <Mic size={13} className={recording ? "animate-pulse" : ""} />}
    </button>
  );
}

// 日付・時間（＋任意で種別・担当者・メモ）を音声から読み取り、構造化されたフィールドとして返すボタン
// full=true の場合は type / editTask / staffName / note まで含めて解析する
function VoiceScheduleButton({ onResult, disabled, full, label }) {
  const [recording, setRecording] = useState(false);
  const [parsing, setParsing] = useState(false);
  const recognitionRef = useRef(null);
  const voiceSupported = typeof window !== "undefined" && (window.SpeechRecognition || window.webkitSpeechRecognition);

  const parseAndApply = async (rawText) => {
    setParsing(true);
    try {
      const res = await fetch("/api/voice-schedule", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transcript: rawText, full: !!full }),
      });
      const data = await res.json();
      if (!res.ok || data.error) return;
      onResult(data.fields || {});
    } catch (e) {
      // 失敗時は何もしない（手動入力にフォールバック）
    } finally {
      setParsing(false);
    }
  };

  const toggle = () => {
    if (disabled || parsing) return;
    if (recording) {
      recognitionRef.current?.stop();
      return;
    }
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) return;
    const recognition = new SpeechRecognition();
    recognition.lang = "ja-JP";
    recognition.continuous = true;
    recognition.interimResults = false;
    let finalText = "";
    recognition.onresult = (event) => {
      let text = "";
      for (let i = 0; i < event.results.length; i++) text += event.results[i][0].transcript;
      finalText = text;
    };
    recognition.onend = () => {
      setRecording(false);
      if (finalText.trim()) parseAndApply(finalText.trim());
    };
    recognition.onerror = () => setRecording(false);
    recognitionRef.current = recognition;
    recognition.start();
    setRecording(true);
  };

  if (!voiceSupported) return null;
  return (
    <button
      type="button"
      onClick={toggle}
      disabled={disabled || parsing}
      title={recording ? "録音を停止" : parsing ? "解析中..." : "音声で日時を入力"}
      className="shrink-0 flex items-center gap-1 rounded-lg disabled:opacity-40 text-[11px] font-semibold px-2"
      style={{ height: 28, background: recording ? "#A32D2D" : "#F4F2EA", color: recording ? "#fff" : "#5F5E5A" }}
    >
      {parsing ? <Loader2 size={13} className="animate-spin" /> : <Mic size={13} className={recording ? "animate-pulse" : ""} />}
      {label && <span>{label}</span>}
    </button>
  );
}

function Badge({ children, tone = "gray" }) {
  const tones = {
    gray: { bg: "#EDEBE4", fg: "#5F5E5A" },
    coral: { bg: "#FBE4F1", fg: "#96185E" },
    teal: { bg: "#E1F4FA", fg: "#0E90B8" },
    amber: { bg: "#FAEEDA", fg: "#854F0B" },
    red: { bg: "#FCEBEB", fg: "#A32D2D" },
    purple: { bg: "#F1E9FB", fg: "#6B3FA0" },
  };
  const t = tones[tone] || tones.gray;
  return (
    <span style={{ background: t.bg, color: t.fg, fontSize: 12, fontWeight: 600, padding: "3px 9px", borderRadius: 999, whiteSpace: "nowrap" }}>
      {children}
    </span>
  );
}

// 「初稿日（編集期限）」と「投稿予定日」を、一目で分かるように並べて表示する共通バッジ
// どの案件がいつまでに作らなければならないか（ダッシュボード・動画制作管理の各カードで共通）
function DeadlineBadges({ reel }) {
  if (!reel) return null;
  const todayStr = new Date().toISOString().slice(0, 10);
  const deadlineOverdue = !!reel.deadline && !reel.checkSubmitted && reel.deadline < todayStr;
  const postOverdue = !!reel.postPlanDate && reel.completedStages < 5 && reel.postPlanDate < todayStr;
  return (
    <>
      {reel.deadline && <Badge tone={deadlineOverdue ? "red" : "gray"}>初稿日 {reel.deadline}</Badge>}
      {reel.postPlanDate && <Badge tone={postOverdue ? "red" : "teal"}>投稿予定日 {reel.postPlanDate}</Badge>}
      {!reel.deadline && !reel.postPlanDate && <Badge tone="gray">初稿日・投稿予定日 未設定</Badge>}
    </>
  );
}

function Field({ label, children }) {
  return (
    <label className="block mb-3">
      <span className="block text-xs font-semibold mb-1" style={{ color: "#5F5E5A" }}>{label}</span>
      {children}
    </label>
  );
}

// Fieldよりも省スペースな、小さいラベル＋詰めた余白の入力欄ラッパー（動画下書き一覧など、一覧性を優先したい画面で使う）。
// コンポーネント関数を使う側の中でその都度定義すると、再レンダリングのたびに別のコンポーネントとして扱われてしまい、
// 中の入力欄がキー入力のたびに再マウントされてフォーカスが外れる（＝文字が入力できないように見える）不具合の原因になるため、
// 必ずここ（モジュールのトップレベル）で定義し、同じ関数を使い回す。
function MiniField({ label, children }) {
  return (
    <div className="min-w-0">
      <p className="text-[9px] mb-0.5 truncate" style={{ color: "#A9A79C" }}>{label}</p>
      {children}
    </div>
  );
}

// A4 PDF出力用のコンテンツをdocument.body直下に描画する（アプリ本体のDOMツリーの外に出すことで、
// 印刷時に「アプリ本体を非表示」「この中身だけ表示」を単純なCSSで安全に切り替えられるようにする。
// こうしないと、印刷対象以外の要素をvisibility:hiddenで隠しても元のレイアウトの高さ分だけ余分な
// 白紙ページが出力されてしまうことがある）
function PrintPortal({ children }) {
  if (typeof document === "undefined") return null;
  return createPortal(children, document.body);
}

const inputCls = "w-full border rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 transition";
const inputStyle = { borderColor: "#DEDACD", background: "#FFFFFF" };

function TextInput(props) {
  return <input {...props} className={inputCls + " " + (props.className || "")} style={{ ...inputStyle, ...(props.style || {}) }} />;
}
function TextArea(props) {
  return <textarea {...props} className={inputCls + " " + (props.className || "")} style={{ ...inputStyle, ...(props.style || {}) }} />;
}

// 押し間違い防止：削除・保存・ステータス変更・完了処理など「押し間違えると困る」重要な操作ボタン全般で使う共通コンポーネント。
// 1回目のクリックでは確定せず「もう一度押して確定」の表示に切り替わり、一定時間内に再度押すと実際の処理（onConfirm）が実行される。
// 画面遷移・タブ切り替え・絞り込み・開閉トグルなど、普段よく使うだけの操作には使わない。
function ConfirmButton({ onConfirm, confirmLabel = "もう一度押して確定", confirmBackground = "#A32D2D", confirmColor = "#fff", confirmMs = 3000, disabled, className, style, children, ...rest }) {
  const [pending, setPending] = useState(false);
  const timerRef = useRef(null);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  const handleClick = () => {
    if (disabled) return;
    if (pending) {
      clearTimeout(timerRef.current);
      setPending(false);
      onConfirm();
    } else {
      setPending(true);
      timerRef.current = setTimeout(() => setPending(false), confirmMs);
    }
  };
  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={disabled}
      className={className}
      style={pending ? { ...style, background: confirmBackground, color: confirmColor, borderColor: confirmBackground } : style}
      {...rest}
    >
      {pending ? confirmLabel : children}
    </button>
  );
}

function PasswordField({ value, onChange, placeholder, ...rest }) {
  const [show, setShow] = useState(false);
  return (
    <div className="relative">
      <TextInput type={show ? "text" : "password"} value={value} onChange={onChange} placeholder={placeholder} className="pr-9" {...rest} />
      <button type="button" onClick={() => setShow(s => !s)} className="absolute right-2 top-1/2 -translate-y-1/2 opacity-50 hover:opacity-90">
        {show ? <EyeOff size={15} /> : <Eye size={15} />}
      </button>
    </div>
  );
}

function Pipeline({ completedStages, onAdvance, onRegress, compact }) {
  const [pending, setPending] = useState(null);
  return (
    <div className="flex items-center" style={{ gap: compact ? 2 : 4 }}>
      {STAGES.map((s, i) => {
        const done = i < completedStages;
        const isNext = i === completedStages;
        const isPending = pending === i;
        const Icon = s.icon;
        return (
          <React.Fragment key={s.key}>
            <button
              type="button"
              title={isPending ? "もう一度押すと確定します" : s.label}
              onClick={(e) => {
                e.stopPropagation();
                if (!onAdvance) return;
                if (pending !== i) { setPending(i); return; }
                setPending(null);
                if (done) { onRegress && onRegress(i); } else { onAdvance(i); }
              }}
              className="flex flex-col items-center group"
              style={{ cursor: onAdvance ? "pointer" : "default" }}
            >
              <div
                className="rounded-full flex items-center justify-center transition"
                style={{
                  width: compact ? 22 : 30, height: compact ? 22 : 30,
                  background: isPending ? "#F6934B" : done ? "#0E90B8" : isNext ? "#D6248A" : "#EDEBE4",
                  color: isPending || done || isNext ? "#fff" : "#8B897F",
                  boxShadow: isPending ? "0 0 0 2px #F6934B55" : "none",
                }}
              >
                <Icon size={compact ? 11 : 14} />
              </div>
              {<span className="mt-1 text-center" style={{ fontSize: compact ? 8 : 10, color: isPending ? "#F6934B" : done ? "#0E90B8" : isNext ? "#D6248A" : "#A9A79C", fontWeight: 600, lineHeight: 1.2 }}>{isPending ? "確認" : done ? s.label : "未完了"}</span>}
            </button>
            {i < STAGES.length - 1 && <div style={{ width: compact ? 8 : 16, height: 2, background: i < completedStages ? "#0E90B8" : "#E4E1D6" }} />}
          </React.Fragment>
        );
      })}
    </div>
  );
}

function LoginScreen({ onAuthed }) {
  const [mode, setMode] = useState("login");
  const [name, setName] = useState("");
  const [roles, setRoles] = useState([]);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const toggleRole = (key) => setRoles(prev => prev.includes(key) ? prev.filter(r => r !== key) : [...prev, key]);

  const submit = async (e) => {
    e.preventDefault();
    setLoading(true);
    setError("");
    try {
      if (mode === "login") {
        const { error: err } = await supabase.auth.signInWithPassword({ email, password });
        if (err) throw err;
      } else {
        if (!name.trim()) throw new Error("名前を入力してください");
        if (roles.length === 0) throw new Error("役割を1つ以上選択してください");
        const { data, error: err } = await supabase.auth.signUp({
          email, password,
          options: { data: { name: name.trim(), roles } },
        });
        if (err) throw err;
        // メール確認が有効な環境では、サインアップ直後はまだ認証済みセッションがなく、
        // プロフィールへの直接更新がRLSで失敗することがあるため、
        // 名前・役割は上記のサインアップ時のメタデータ経由（DB側のトリガーで反映）で確実に設定する。
        // ここではセッションが確立している場合のみ、念のため補助的に反映を試みる。
        if (data?.user && data?.session) {
          const { error: updErr } = await supabase.from("profiles").update({ name: name.trim(), roles }).eq("auth_user_id", data.user.id);
          if (updErr) console.error("profile update failed", updErr);
        }
      }
      onAuthed && onAuthed();
    } catch (e) {
      setError(e.message === "Invalid login credentials" ? "メールアドレスまたはパスワードが違います。" : e.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center px-4" style={{ background: "#16171B" }}>
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <div className="inline-flex items-center justify-center mb-4" style={{ width: 64, height: 64 }}>
            <img src="/logo-mark.png" alt="ReVALUE" style={{ width: "100%", height: "100%", objectFit: "contain" }} />
          </div>
          <h1 style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 26, fontWeight: 700, color: "#FAF8F3" }}>ReVALUE Studio</h1>
          <p className="text-sm mt-1" style={{ color: "#8B897F" }}>SNS運用代行 業務管理システム</p>
        </div>

        <form className="rounded-2xl p-6" style={{ background: "#FAF8F3" }} onSubmit={submit}>
          <div className="flex rounded-xl overflow-hidden mb-4 border" style={{ borderColor: "#DEDACD" }}>
            <button type="button" onClick={() => setMode("login")} className="flex-1 text-sm font-semibold py-2" style={{ background: mode === "login" ? "#16171B" : "#fff", color: mode === "login" ? "#fff" : "#5F5E5A" }}>ログイン</button>
            <button type="button" onClick={() => setMode("signup")} className="flex-1 text-sm font-semibold py-2" style={{ background: mode === "signup" ? "#16171B" : "#fff", color: mode === "signup" ? "#fff" : "#5F5E5A" }}>初めての方はこちら</button>
          </div>

          {mode === "signup" && (
            <>
              <Field label="名前"><TextInput name="name" value={name} onChange={e => setName(e.target.value)} placeholder="山田 太郎" /></Field>
              <Field label="役割（複数選択可）">
                <div className="grid grid-cols-3 gap-2">
                  {SELECTABLE_ROLES.map(r => (
                    <button key={r.key} onClick={() => toggleRole(r.key)} type="button"
                      className="flex flex-col items-center gap-1 py-2 rounded-lg border"
                      style={{ borderColor: roles.includes(r.key) ? "#16171B" : "#DEDACD", background: roles.includes(r.key) ? "#16171B" : "#fff" }}>
                      <r.icon size={16} color={roles.includes(r.key) ? "#fff" : "#5F5E5A"} />
                      <span className="text-[11px] font-semibold" style={{ color: roles.includes(r.key) ? "#fff" : "#5F5E5A" }}>{r.label}</span>
                    </button>
                  ))}
                </div>
              </Field>
            </>
          )}

          <Field label="メールアドレス"><TextInput type="email" name="email" autoComplete="username" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com" /></Field>
          <Field label="パスワード">
            <PasswordField name="password" autoComplete={mode === "login" ? "current-password" : "new-password"} value={password} onChange={e => setPassword(e.target.value)} placeholder="8文字以上" />
          </Field>

          {error && <p className="text-xs mb-2" style={{ color: "#A32D2D" }}>{error}</p>}

          <button
            type="submit"
            disabled={loading || !email.trim() || !password.trim() || (mode === "signup" && !name.trim())}
            className="w-full text-sm font-semibold py-2.5 rounded-xl text-white mt-2 disabled:opacity-40 flex items-center justify-center gap-2"
            style={{ background: "#D6248A" }}
          >
            {loading && <Loader2 size={14} className="animate-spin" />}
            {mode === "login" ? "ログイン" : "アカウントを作成してログイン"}
          </button>
          {mode === "signup" && (
            <p className="text-[11px] mt-2 text-center" style={{ color: "#A9A79C" }}>連絡先や契約形態などの詳細プロフィールは、ログイン後「メンバー管理」から登録・編集できます。</p>
          )}
        </form>
      </div>
    </div>
  );
}

function ClientForm({ client, finance, isAdmin, onSave, onCancel, onDirtyChange }) {
  const initial = useRef({ ...emptyClient(), ...client, instagram: { ...emptyClient().instagram, ...client.instagram }, tiktok: { ...emptyClient().tiktok, ...client.tiktok }, youtube: { ...emptyClient().youtube, ...client.youtube } });
  const initialF = useRef(finance || emptyFinance(client.id));
  const [c, setC] = useState(initial.current);
  const [f, setF] = useState(initialF.current);
  const dirty = JSON.stringify(c) !== JSON.stringify(initial.current) || JSON.stringify(f) !== JSON.stringify(initialF.current);

  useEffect(() => {
    onDirtyChange && onDirtyChange("client-form", dirty);
    return () => { onDirtyChange && onDirtyChange("client-form", false); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirty]);

  useEffect(() => {
    if (!dirty) return;
    const handler = (e) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  const requestCancel = () => {
    if (dirty) {
      const proceed = window.confirm("保存されていない変更があります。\n「OK」で保存せずに閉じる、「キャンセル」で編集を続けます。");
      if (!proceed) return;
    }
    onCancel();
  };

  const set = (path, val) => {
    setC(prev => {
      const next = { ...prev };
      if (path.includes(".")) {
        const [a, b] = path.split(".");
        next[a] = { ...next[a], [b]: val };
      } else next[path] = val;
      return next;
    });
  };
  const setFin = (key, val) => setF(prev => ({ ...prev, [key]: val }));
  return (
    <div className="rounded-2xl p-5 border" style={{ borderColor: "#DEDACD", background: "#fff" }}>
      {dirty && (
        <div className="rounded-xl p-2.5 mb-3 text-xs font-semibold" style={{ background: "#FBE4F1", color: "#96185E" }}>
          未保存の変更があります。下の「保存する」を押してください。
        </div>
      )}
      <div className="grid md:grid-cols-2 gap-x-6">
        <Field label="会社名"><TextInput value={c.companyName} onChange={e => set("companyName", e.target.value)} placeholder="株式会社〇〇" /></Field>
        <Field label="代表者名"><TextInput value={c.ceoName} onChange={e => set("ceoName", e.target.value)} placeholder="代表 太郎" /></Field>
        <Field label="住所"><TextInput value={c.address} onChange={e => set("address", e.target.value)} placeholder="沖縄県那覇市..." /></Field>
        <Field label="Webサイト"><TextInput value={c.website} onChange={e => set("website", e.target.value)} placeholder="https://example.com" /></Field>
        <Field label="運用プラン"><TextInput value={c.plan} onChange={e => set("plan", e.target.value)} placeholder="スタンダードプラン" /></Field>
        <Field label="契約状況">
          <div className="flex items-center gap-2 flex-wrap">
            {CONTRACT_STATUS_OPTIONS.map(o => (
              <label key={o.key} className="flex items-center gap-1.5 text-xs font-semibold px-3 py-2 rounded-lg border cursor-pointer" style={{ borderColor: (c.contractStatus || "active") === o.key ? "#D6248A" : "#DEDACD", background: (c.contractStatus || "active") === o.key ? "#FBE4F1" : "#fff", color: (c.contractStatus || "active") === o.key ? "#D6248A" : "#5F5E5A" }}>
                <input type="radio" checked={(c.contractStatus || "active") === o.key} onChange={() => set("contractStatus", o.key)} />
                {o.label}
              </label>
            ))}
          </div>
        </Field>
        <Field label="契約終了予定日"><TextInput type="date" value={c.contractEndDate} onChange={e => set("contractEndDate", e.target.value)} /></Field>
        <Field label="事業内容"><TextArea rows={2} value={c.business} onChange={e => set("business", e.target.value)} placeholder="美容室経営 / ヘアサロン" /></Field>
        <Field label="アピールポイント"><TextArea rows={2} value={c.appeal} onChange={e => set("appeal", e.target.value)} placeholder="低価格、地域No.1の技術力など" /></Field>
        <Field label="登場人物（任意）"><TextArea rows={2} value={c.castInfo || ""} onChange={e => set("castInfo", e.target.value)} placeholder="動画に登場するスタッフ・出演者など" /></Field>
        <Field label="月の動画制作本数"><TextInput type="number" value={c.monthlyCount} onChange={e => set("monthlyCount", e.target.value)} /></Field>
        <Field label="制作本数（短期契約用・任意）"><TextInput type="number" value={c.shortTermCount} onChange={e => set("shortTermCount", e.target.value)} placeholder="例：単発契約で合計5本など" /></Field>
        <Field label="投稿曜日">
          <div className="flex gap-1">
            {WEEKDAYS.map((w, i) => {
              const checked = (c.postDays || []).includes(i);
              return (
                <button key={i} type="button" onClick={() => set("postDays", checked ? (c.postDays || []).filter(d => d !== i) : [...(c.postDays || []), i])}
                  className="w-8 h-8 rounded-lg text-xs font-semibold border"
                  style={{ borderColor: checked ? "#16171B" : "#DEDACD", background: checked ? "#16171B" : "#fff", color: checked ? "#fff" : "#5F5E5A" }}>
                  {w}
                </button>
              );
            })}
          </div>
        </Field>
        <Field label="備考メモ"><TextArea rows={2} value={c.notes} onChange={e => set("notes", e.target.value)} /></Field>
      </div>

      <div className="grid md:grid-cols-3 gap-x-6 mt-2 pt-4 border-t" style={{ borderColor: "#EFEDE4" }}>
        <div>
          <p className="text-xs font-bold mb-2 flex items-center gap-1" style={{ color: "#96185E" }}><Instagram size={13} /> Instagram</p>
          <Field label="URL"><TextInput value={c.instagram.url} onChange={e => set("instagram.url", e.target.value)} placeholder="https://instagram.com/..." /></Field>
          <Field label="ID"><TextInput value={c.instagram.id} onChange={e => set("instagram.id", e.target.value)} /></Field>
          <Field label="パスワード"><PasswordField value={c.instagram.password} onChange={e => set("instagram.password", e.target.value)} /></Field>
        </div>
        <div>
          <p className="text-xs font-bold mb-2" style={{ color: "#16171B" }}>TikTok</p>
          <Field label="URL"><TextInput value={c.tiktok.url} onChange={e => set("tiktok.url", e.target.value)} placeholder="https://tiktok.com/@..." /></Field>
          <Field label="ID"><TextInput value={c.tiktok.id} onChange={e => set("tiktok.id", e.target.value)} /></Field>
          <Field label="パスワード"><PasswordField value={c.tiktok.password} onChange={e => set("tiktok.password", e.target.value)} /></Field>
        </div>
        <div>
          <p className="text-xs font-bold mb-2" style={{ color: "#A32D2D" }}>YouTube</p>
          <Field label="URL"><TextInput value={c.youtube.url} onChange={e => set("youtube.url", e.target.value)} placeholder="https://youtube.com/@..." /></Field>
          <Field label="ID"><TextInput value={c.youtube.id} onChange={e => set("youtube.id", e.target.value)} /></Field>
        </div>
      </div>

      <div className="mt-2 pt-4 border-t" style={{ borderColor: "#EFEDE4" }}>
        <p className="text-xs font-bold mb-2" style={{ color: "#16171B" }}>指定ハッシュタグ（動画のキャプション作成時、末尾に自動で追加されます）</p>
        <div className="grid grid-cols-3 gap-2">
          <TextInput value={c.hashtag1} onChange={e => set("hashtag1", e.target.value)} placeholder="#タグ1" />
          <TextInput value={c.hashtag2} onChange={e => set("hashtag2", e.target.value)} placeholder="#タグ2" />
          <TextInput value={c.hashtag3} onChange={e => set("hashtag3", e.target.value)} placeholder="#タグ3" />
        </div>
      </div>

      {isAdmin && (
        <div className="mt-2 pt-4 border-t" style={{ borderColor: "#EFEDE4" }}>
          <p className="text-xs font-bold mb-2 flex items-center gap-1" style={{ color: "#16171B" }}><Wallet size={13} /> 契約・料金情報（経理管理と連動）</p>
          <div className="grid md:grid-cols-4 gap-x-4">
            <Field label="契約開始日"><TextInput type="date" value={f.contractStart} onChange={e => setFin("contractStart", e.target.value)} /></Field>
            <Field label="契約終了日"><TextInput type="date" value={f.contractEnd} onChange={e => setFin("contractEnd", e.target.value)} /></Field>
            <Field label="月額料金"><TextInput type="number" value={f.monthlyFee} onChange={e => setFin("monthlyFee", e.target.value)} placeholder="円" /></Field>
            <Field label="契約料金"><TextInput type="number" value={f.contractFee} onChange={e => setFin("contractFee", e.target.value)} placeholder="円" /></Field>
          </div>
          <p className="text-[11px]" style={{ color: "#A9A79C" }}>請求日・入金ステータスの管理は「経理管理」ページから行えます。</p>
        </div>
      )}

      <div className="mt-2 pt-4 border-t" style={{ borderColor: "#EFEDE4" }}>
        <p className="text-xs font-bold mb-2" style={{ color: "#16171B" }}>初期設定タスク</p>
        <div className="grid md:grid-cols-2 gap-3">
          {SETUP_TASK_FIELDS.map(f2 => {
            const tasks = getSetupTasks(c);
            const val = tasks[f2.key];
            return (
              <div key={f2.key} className="flex items-center justify-between rounded-lg px-3 py-2" style={{ background: "#FAF8F3" }}>
                <span className="text-xs font-semibold">{f2.label}</span>
                <div className="flex gap-1">
                  {[{ v: "pending", label: "未完了" }, { v: "done", label: "✅完了" }, { v: "unnecessary", label: "不要" }].map(opt => (
                    <button key={opt.v} type="button" onClick={() => set("setupTasks", { ...tasks, [f2.key]: opt.v })}
                      className="text-[11px] font-semibold px-2 py-1 rounded-md border"
                      style={{ borderColor: val === opt.v ? "#16171B" : "#DEDACD", background: val === opt.v ? "#16171B" : "#fff", color: val === opt.v ? "#fff" : "#5F5E5A" }}>
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="flex justify-end gap-2 mt-4">
        <button onClick={requestCancel} className="text-sm font-semibold px-4 py-2 rounded-lg border" style={{ borderColor: "#DEDACD" }}>キャンセル</button>
        <ConfirmButton onConfirm={() => onSave(c, f)} disabled={!c.companyName.trim()} className="text-sm font-semibold px-4 py-2 rounded-lg text-white disabled:opacity-40" style={{ background: "#16171B" }}>保存する</ConfirmButton>
      </div>
    </div>
  );
}

function ClientsPage({ clients, setClients, finance, setFinance, reels, users, currentUser, onOpenClient, onDirtyChange }) {
  const [editing, setEditing] = useState(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [statusFilter, setStatusFilter] = useState("");
  // クライアント情報の編集は、統括管理者・動画撮影者・画像作成者のみ
  const canEdit = ["admin", "shooter", "designer"].some(r => (currentUser.roles || []).includes(r));
  const isAdmin = (currentUser.roles || []).includes("admin");

  const save = (c, f) => {
    setClients(prev => {
      const exists = prev.some(x => x.id === c.id);
      return exists ? prev.map(x => x.id === c.id ? c : x) : [...prev, c];
    });
    if (f) {
      setFinance(prev => {
        const exists = prev.some(x => x.clientId === c.id);
        return exists ? prev.map(x => x.clientId === c.id ? f : x) : [...prev, f];
      });
    }
    setEditing(null);
  };
  const remove = (id) => {
    setClients(prev => prev.filter(x => x.id !== id));
    setConfirmDeleteId(null);
  };

  if (editing) return <ClientForm client={editing} finance={finance.find(x => x.clientId === editing.id)} isAdmin={isAdmin} onSave={save} onCancel={() => setEditing(null)} onDirtyChange={onDirtyChange} />;

  // 解約中のクライアントは一覧の下の方にまとめて表示する（契約中・停止中が優先表示される）
  const filteredClients = clients
    .filter(c => !statusFilter || (c.contractStatus || "active") === statusFilter)
    .map((c, i) => ({ c, i }))
    .sort((a, b) => {
      const aCancelled = (a.c.contractStatus || "active") === "cancelled" ? 1 : 0;
      const bCancelled = (b.c.contractStatus || "active") === "cancelled" ? 1 : 0;
      if (aCancelled !== bCancelled) return aCancelled - bCancelled;
      return a.i - b.i;
    })
    .map(({ c }) => c);

  return (
    <div>
      <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
        <h2 style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 20, fontWeight: 700 }}>クライアント管理</h2>
        <div className="flex items-center gap-2 flex-wrap">
          <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 160 }}>
            <option value="">契約状況（全て）</option>
            {CONTRACT_STATUS_OPTIONS.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
          </select>
          {canEdit && (
            <button onClick={() => setEditing(emptyClient())} className="flex items-center gap-1 text-sm font-semibold px-4 py-2 rounded-lg text-white" style={{ background: "#D6248A" }}>
              <Plus size={15} /> クライアント追加
            </button>
          )}
        </div>
      </div>
      {filteredClients.length === 0 && (
        <div className="text-center py-16 rounded-2xl border border-dashed" style={{ borderColor: "#DEDACD", color: "#8B897F" }}>
          該当するクライアントがいません。
        </div>
      )}
      <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-3">
        {filteredClients.map(c => {
          const isCancelled = (c.contractStatus || "active") === "cancelled";
          return (
          <div key={c.id} className="rounded-2xl p-4 border cursor-pointer hover:shadow-sm transition" style={{ borderColor: "#DEDACD", background: isCancelled ? "#F4F2EA" : "#fff", opacity: isCancelled ? 0.6 : 1 }} onClick={() => onOpenClient(c.id)}>
            <div className="flex items-start justify-between">
              <div>
                <p className="font-bold" style={{ fontFamily: "'Space Grotesk', sans-serif", color: isCancelled ? "#8B897F" : undefined }}>{c.companyName}</p>
                <p className="text-xs mt-0.5" style={{ color: "#8B897F" }}>{c.ceoName}</p>
              </div>
              {canEdit && (
                <div className="flex gap-1 items-center" onClick={e => e.stopPropagation()}>
                  {confirmDeleteId === c.id ? (
                    <>
                      <button onClick={() => remove(c.id)} className="text-[11px] font-semibold px-2 py-1 rounded text-white" style={{ background: "#A32D2D" }}>本当に削除</button>
                      <button onClick={() => setConfirmDeleteId(null)} className="p-1.5 rounded-lg hover:bg-black/5"><X size={14} /></button>
                    </>
                  ) : (
                    <>
                      <button onClick={() => setEditing(c)} className="p-1.5 rounded-lg hover:bg-black/5"><Pencil size={14} /></button>
                      {isAdmin && <button onClick={() => setConfirmDeleteId(c.id)} className="p-1.5 rounded-lg hover:bg-black/5"><Trash2 size={14} /></button>}
                    </>
                  )}
                </div>
              )}
            </div>
            <p className="text-xs mt-2 line-clamp-2" style={{ color: "#5F5E5A" }}>{c.business}</p>
            <div className="flex items-center gap-1.5 mt-3 flex-wrap">
              <Badge tone={CONTRACT_STATUS_OPTIONS.find(o => o.key === (c.contractStatus || "active"))?.tone}>{CONTRACT_STATUS_OPTIONS.find(o => o.key === (c.contractStatus || "active"))?.label}</Badge>
              <Badge tone="coral">{c.plan || "プラン未設定"}</Badge>
              <Badge tone="gray">月{c.monthlyCount || 0}本</Badge>
            </div>
            {(c.website || c.instagram?.url || c.tiktok?.url || c.youtube?.url) && (
              <div className="flex items-center gap-1.5 mt-2 flex-wrap" onClick={e => e.stopPropagation()}>
                {c.website && (
                  <a href={c.website} target="_blank" rel="noreferrer" className="text-[11px] font-semibold px-2 py-1 rounded-lg flex items-center gap-1" style={{ background: "#E1F4FA", color: "#0E90B8" }}>
                    <Link2 size={11} /> Webサイト
                  </a>
                )}
                {c.instagram?.url && (
                  <a href={c.instagram.url} target="_blank" rel="noreferrer" className="text-[11px] font-semibold px-2 py-1 rounded-lg flex items-center gap-1" style={{ background: "#FBE4F1", color: "#96185E" }}>
                    <Instagram size={11} /> Instagram
                  </a>
                )}
                {c.tiktok?.url && (
                  <a href={c.tiktok.url} target="_blank" rel="noreferrer" className="text-[11px] font-semibold px-2 py-1 rounded-lg flex items-center gap-1" style={{ background: "#EDEBE4", color: "#16171B" }}>
                    <ExternalLink size={11} /> TikTok
                  </a>
                )}
                {c.youtube?.url && (
                  <a href={c.youtube.url} target="_blank" rel="noreferrer" className="text-[11px] font-semibold px-2 py-1 rounded-lg flex items-center gap-1" style={{ background: "#FCEBEB", color: "#A32D2D" }}>
                    <ExternalLink size={11} /> YouTube
                  </a>
                )}
              </div>
            )}
          </div>
          );
        })}
      </div>
    </div>
  );
}

function ClientDetail({ client, clients, setClients, finance, setFinance, reels, users, currentUser, onBack, onGoReels, onGoReelDetail, onDirtyChange }) {
  const [editing, setEditing] = useState(false);
  // クライアント情報の編集は、統括管理者・動画撮影者・画像作成者のみ
  const canEdit = ["admin", "shooter", "designer"].some(r => (currentUser.roles || []).includes(r));
  const isAdmin = (currentUser.roles || []).includes("admin");

  const clientReels = reels.filter(r => r.clientId === client.id);
  const postedCount = clientReels.filter(r => r.completedStages >= 5).length;

  if (editing) {
    return <ClientForm client={client} finance={finance.find(x => x.clientId === client.id)} isAdmin={isAdmin} onCancel={() => setEditing(false)} onDirtyChange={onDirtyChange} onSave={(c, f) => {
      setClients(prev => prev.map(x => x.id === c.id ? c : x));
      if (f) {
        setFinance(prev => {
          const exists = prev.some(x => x.clientId === c.id);
          return exists ? prev.map(x => x.clientId === c.id ? f : x) : [...prev, f];
        });
      }
      setEditing(false);
    }} />;
  }

  return (
    <div>
      <button onClick={onBack} className="flex items-center gap-1 text-sm font-semibold mb-4" style={{ color: "#8B897F" }}><ArrowLeft size={15} /> クライアント一覧</button>

      <div className="rounded-2xl p-5 border mb-4" style={{ borderColor: "#DEDACD", background: "#fff" }}>
        <div className="flex items-start justify-between">
          <div>
            <h2 style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 22, fontWeight: 700 }}>{client.companyName}</h2>
            <p className="text-sm mt-0.5 flex items-center gap-1" style={{ color: "#5F5E5A" }}><User size={13} />{client.ceoName}</p>
            <p className="text-sm mt-0.5 flex items-center gap-1" style={{ color: "#5F5E5A" }}><MapPin size={13} />{client.address}</p>
            {client.website && <a href={client.website} target="_blank" rel="noreferrer" className="text-sm mt-0.5 flex items-center gap-1" style={{ color: "#96185E" }}><Link2 size={13} />{client.website}</a>}
          </div>
          {canEdit && <button onClick={() => setEditing(true)} className="p-2 rounded-lg border" style={{ borderColor: "#DEDACD" }}><Pencil size={15} /></button>}
        </div>

        <div className="grid md:grid-cols-2 gap-4 mt-4 pt-4 border-t" style={{ borderColor: "#EFEDE4" }}>
          <div>
            <p className="text-xs font-semibold mb-1" style={{ color: "#8B897F" }}>事業内容</p>
            <p className="text-sm">{client.business || "―"}</p>
          </div>
          <div>
            <p className="text-xs font-semibold mb-1" style={{ color: "#8B897F" }}>アピールポイント</p>
            <p className="text-sm">{client.appeal || "―"}</p>
          </div>
          <div>
            <p className="text-xs font-semibold mb-1" style={{ color: "#8B897F" }}>登場人物</p>
            <p className="text-sm">{client.castInfo || "―"}</p>
          </div>
          <div>
            <p className="text-xs font-semibold mb-1" style={{ color: "#8B897F" }}>契約状況</p>
            <Badge tone={CONTRACT_STATUS_OPTIONS.find(o => o.key === (client.contractStatus || "active"))?.tone}>{CONTRACT_STATUS_OPTIONS.find(o => o.key === (client.contractStatus || "active"))?.label}</Badge>
          </div>
          <div>
            <p className="text-xs font-semibold mb-1" style={{ color: "#8B897F" }}>プラン / 月間本数</p>
            <p className="text-sm">{client.plan || "―"} ・ 月{client.monthlyCount || 0}本{client.shortTermCount ? ` ・ 短期契約 計${client.shortTermCount}本` : ""}</p>
          </div>
          <div>
            <p className="text-xs font-semibold mb-1" style={{ color: "#8B897F" }}>契約終了予定日</p>
            <p className="text-sm">{client.contractEndDate || "―"}</p>
          </div>
          <div>
            <p className="text-xs font-semibold mb-1" style={{ color: "#8B897F" }}>投稿曜日</p>
            <p className="text-sm">{(client.postDays || []).length > 0 ? client.postDays.slice().sort().map(i => WEEKDAYS[i]).join("・") : "―"}</p>
          </div>
          <div>
            <p className="text-xs font-semibold mb-1" style={{ color: "#8B897F" }}>備考</p>
            <p className="text-sm">{client.notes || "―"}</p>
          </div>
        </div>

        <div className="mt-4 pt-4 border-t" style={{ borderColor: "#EFEDE4" }}>
          <p className="text-xs font-semibold mb-2" style={{ color: "#8B897F" }}>初期設定タスク</p>
          <div className="flex flex-wrap gap-1.5">
            {SETUP_TASK_FIELDS.map(f => {
              const val = getSetupTasks(client)[f.key];
              const tone = val === "done" ? "teal" : val === "unnecessary" ? "gray" : "amber";
              const text = val === "done" ? `✅ ${f.label}` : val === "unnecessary" ? `${f.label}（不要）` : `${f.label}（未完了）`;
              return <Badge key={f.key} tone={tone}>{text}</Badge>;
            })}
          </div>
        </div>

        {isAdmin && (
          <div className="mt-4 pt-4 border-t" style={{ borderColor: "#EFEDE4" }}>
            <p className="text-xs font-semibold mb-2 flex items-center gap-1" style={{ color: "#8B897F" }}><Wallet size={12} /> 契約・料金情報（統括管理者専用・経理管理と連動）</p>
            {(() => {
              const cf = finance.find(x => x.clientId === client.id) || emptyFinance(client.id);
              return (
                <div className="grid md:grid-cols-4 gap-4">
                  <div><p className="text-xs" style={{ color: "#8B897F" }}>契約開始日</p><p className="text-sm">{cf.contractStart || "―"}</p></div>
                  <div><p className="text-xs" style={{ color: "#8B897F" }}>契約終了日</p><p className="text-sm">{cf.contractEnd || "―"}</p></div>
                  <div><p className="text-xs" style={{ color: "#8B897F" }}>月額料金</p><p className="text-sm">{cf.monthlyFee ? `¥${parseFloat(cf.monthlyFee).toLocaleString()}` : "―"}</p></div>
                  <div><p className="text-xs" style={{ color: "#8B897F" }}>契約料金</p><p className="text-sm">{cf.contractFee ? `¥${parseFloat(cf.contractFee).toLocaleString()}` : "―"}</p></div>
                </div>
              );
            })()}
          </div>
        )}

        <div className="grid md:grid-cols-3 gap-4 mt-4 pt-4 border-t" style={{ borderColor: "#EFEDE4" }}>
          {[{ label: "Instagram", data: client.instagram, hasPassword: true }, { label: "TikTok", data: client.tiktok, hasPassword: true }, { label: "YouTube", data: client.youtube || {}, hasPassword: false }].map(sns => (
            <div key={sns.label} className="rounded-xl p-3" style={{ background: "#FAF8F3" }}>
              <p className="text-xs font-bold mb-2">{sns.label}</p>
              {sns.data.url ? (
                <a href={sns.data.url} target="_blank" rel="noreferrer" className="text-xs flex items-center gap-1 mb-1" style={{ color: "#96185E" }}>{sns.data.url} <ExternalLink size={11} /></a>
              ) : <p className="text-xs mb-1" style={{ color: "#A9A79C" }}>URL未設定</p>}
              <p className="text-xs" style={{ color: "#5F5E5A" }}>ID: {sns.data.id || "―"}</p>
              {sns.hasPassword && <p className="text-xs" style={{ color: "#5F5E5A" }}>PW: {sns.data.password ? "••••••••" : "―"}</p>}
            </div>
          ))}
        </div>

        <div className="mt-4 pt-4 border-t" style={{ borderColor: "#EFEDE4" }}>
          <p className="text-xs font-semibold mb-1" style={{ color: "#8B897F" }}>指定ハッシュタグ</p>
          <p className="text-sm">{[client.hashtag1, client.hashtag2, client.hashtag3].filter(Boolean).join(" ") || "―"}</p>
        </div>

        <div className="flex items-center gap-2 mt-4">
          <button onClick={() => onGoReels(client.id)} className="text-sm font-semibold px-4 py-2 rounded-lg text-white flex items-center gap-1.5" style={{ background: "#16171B" }}>
            <Video size={15} /> 動画制作管理を開く
          </button>
          <Badge tone="teal">今月投稿済み {postedCount}/{clientReels.length}</Badge>
        </div>
      </div>
    </div>
  );
}

// 文章中のURLをリンク化して表示する
function Linkify({ text }) {
  if (!text) return null;
  const urlPattern = /(https?:\/\/[^\s]+)/g;
  const parts = text.split(urlPattern);
  return (
    <>
      {parts.map((part, i) => {
        if (part.match(urlPattern)) {
          return <a key={i} href={part} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()} style={{ color: "#0E90B8", textDecoration: "underline", wordBreak: "break-all" }}>{part}</a>;
        }
        return <span key={i}>{part}</span>;
      })}
    </>
  );
}

function timeAgo(ts) {
  const d = new Date(ts);
  return d.toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function ReelCard({ reel, client, users, calendarEvents, setCalendarEvents, onChange, onDelete, onDuplicate, canEdit, currentUser, showClient, pastCaptions, pastInstructions, pastCaptionInstructions, number, startExpanded, onDirtyChange }) {
  const [expanded, setExpanded] = useState(!!startExpanded);
  const cardRef = useRef(null);
  useEffect(() => {
    if (startExpanded && cardRef.current) {
      cardRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [genLoading, setGenLoading] = useState(false);
  const [genError, setGenError] = useState("");
  const [transcriptCleanLoading, setTranscriptCleanLoading] = useState(false);
  const [transcriptFileError, setTranscriptFileError] = useState("");
  const [roleSchedule, setRoleSchedule] = useState({});
  const setRoleScheduleField = (roleKey, patch) => setRoleSchedule(prev => ({ ...prev, [roleKey]: { ...(prev[roleKey] || { startDate: "", endDate: "", startTime: "", endTime: "" }), ...patch } }));
  // 入力中でない項目は、ダッシュボード側で登録された最新のカレンダー予定を初期値として表示する（ダッシュボードとの自動反映）
  const clearRoleScheduleOverride = (roleKey) => setRoleSchedule(prev => { const next = { ...prev }; delete next[roleKey]; return next; });
  const currentRoleEvent = (editTask) => (calendarEvents || []).find(e => e.type === "edit" && e.editTask === editTask && e.reelIds && e.reelIds.length === 1 && e.reelIds[0] === reel.id);
  const savedRoleSchedule = (editTask) => {
    const ev = currentRoleEvent(editTask);
    return ev ? { startDate: ev.startDate || "", endDate: ev.endDate || "", startTime: ev.startTime || "", endTime: ev.endTime || "" } : { startDate: "", endDate: "", startTime: "", endTime: "" };
  };
  // ①カット・②初稿は、前の工程が完了してからでないと完了にできない
  const canToggleCut = () => !!reel.cutEditorId;
  const canToggleDraft = () => !!reel.draftAssigneeId && !!reel.cutDone;
  const toggleCutDone = () => {
    if (!reel.cutDone && !canToggleCut()) return;
    const nextDone = !reel.cutDone;
    const patch = { cutDone: nextDone };
    if (!nextDone) {
      patch.draftDone = false;
      if (reel.completedStages >= 3) patch.completedStages = 2;
    } else if (reel.draftDone) {
      patch.completedStages = Math.max(reel.completedStages, 3);
    }
    update(patch);
  };
  const toggleDraftDone = () => {
    if (!reel.draftDone && !canToggleDraft()) return;
    const nextDone = !reel.draftDone;
    const patch = { draftDone: nextDone };
    if (nextDone) patch.completedStages = Math.max(reel.completedStages, 3);
    else if (reel.completedStages >= 3) patch.completedStages = 2;
    update(patch);
  };
  const [transcriptCleanError, setTranscriptCleanError] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [draft, setDraft] = useState(reel);
  const [dirty, setDirty] = useState(false);
  const [justSaved, setJustSaved] = useState(false);

  useEffect(() => {
    onDirtyChange && onDirtyChange(reel.id, dirty);
    return () => { onDirtyChange && onDirtyChange(reel.id, false); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirty, reel.id]);

  const [recording, setRecording] = useState(false);
  const [showVoiceInput, setShowVoiceInput] = useState(false);
  const [showCheckDetail, setShowCheckDetail] = useState(false);
  const [showCaptionDetail, setShowCaptionDetail] = useState(false);
  const [showPostDetail, setShowPostDetail] = useState(false);
  const [showShootDetail, setShowShootDetail] = useState(false);
  const [voiceTranscript, setVoiceTranscript] = useState("");
  const [voiceLoading, setVoiceLoading] = useState(false);
  const [voiceError, setVoiceError] = useState("");
  const [voiceFilledFields, setVoiceFilledFields] = useState(null);
  const recognitionRef = useRef(null);
  const voiceSupported = typeof window !== "undefined" && (window.SpeechRecognition || window.webkitSpeechRecognition);

  const startRecording = () => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setVoiceError("お使いのブラウザは音声入力に対応していません（Chromeでのご利用を推奨します）。");
      return;
    }
    setVoiceError("");
    setVoiceFilledFields(null);
    setVoiceTranscript("");
    const recognition = new SpeechRecognition();
    recognition.lang = "ja-JP";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      let finalText = "";
      for (let i = 0; i < event.results.length; i++) {
        finalText += event.results[i][0].transcript;
      }
      setVoiceTranscript(finalText);
    };
    recognition.onerror = () => {
      setVoiceError("音声の認識中にエラーが発生しました。もう一度お試しください。");
      setRecording(false);
    };
    recognition.onend = () => {
      setRecording(false);
    };
    recognitionRef.current = recognition;
    recognition.start();
    setRecording(true);
  };

  const stopRecording = () => {
    recognitionRef.current?.stop();
    setRecording(false);
  };

  const applyVoiceInput = async () => {
    if (!voiceTranscript.trim()) return;
    setVoiceLoading(true);
    setVoiceError("");
    try {
      const res = await fetch("/api/voice-fill", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transcript: voiceTranscript }),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || "振り分けに失敗しました");
      set(data.fields);
      setVoiceFilledFields(Object.keys(data.fields || {}));
    } catch (e) {
      setVoiceError("振り分けに失敗しました：" + (e.message || "不明なエラー"));
    } finally {
      setVoiceLoading(false);
    }
  };

  useEffect(() => { setDraft(reel); setDirty(false); }, [reel.id]);

  const editors = users.filter(u => (u.roles || []).includes("editor"));
  const shooters = users.filter(u => (u.roles || []).includes("shooter"));
  const directors = users.filter(u => (u.roles || []).includes("director"));
  const snsStaff = users.filter(u => (u.roles || []).includes("sns"));
  // ①カット・②初稿の担当者候補（登録メンバー + AI社員）
  const cutDraftAssigneeOptions = [...editors, { id: AI_STAFF_ID, name: "AI社員" }];
  const isAdmin = currentUser?.roles?.includes("admin");

  // 「誰が記入すべきか」を表示するためのヘルパー（担当者の名前を「〇〇さんが記入する」の形で返す）
  const personName = (id) => (id === AI_STAFF_ID ? "AI社員" : users.find(u => u.id === id)?.name) || "";
  const assigneeNote = (id) => personName(id) ? `${personName(id)}さんが記入する` : "担当者未設定";
  const assigneeNoteMulti = (ids) => {
    const names = [...new Set((ids || []).map(personName).filter(Boolean))];
    return names.length ? `${names.join("・")}さんが記入する` : "担当者未設定";
  };

  const syncEditCalendar = (updated) => {
    syncReelEditCalendar(setCalendarEvents, updated.id, updated.editStartDate, updated.editEndDate);
  };

  // 「保存する」ボタンを押すまで反映されない、下書き編集用
  const set = (patch) => { setDraft(prev => ({ ...prev, ...patch })); setDirty(true); };
  const saveDraft = () => {
    onChange(draft);
    if (draft.editStartDate !== reel.editStartDate || draft.editEndDate !== reel.editEndDate) {
      syncEditCalendar(draft);
    }
    setDirty(false);
    setJustSaved(true);
    setTimeout(() => setJustSaved(false), 2000);
  };

  // チェックリストの提出やパイプラインのクリックなど、即座に反映すべき操作用
  const update = (patch) => {
    const updated = { ...reel, ...patch };
    onChange(updated);
    setDraft(prev => ({ ...prev, ...patch }));
    if ("editStartDate" in patch || "editEndDate" in patch) {
      syncEditCalendar(updated);
    }
  };

  const buildHashtagSuffix = () => {
    const tags = [client?.hashtag1, client?.hashtag2, client?.hashtag3]
      .map(t => (t || "").trim())
      .filter(Boolean)
      .map(t => t.startsWith("#") ? t : "#" + t);
    return tags.join("\n");
  };

  const handleTranscriptFile = (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setTranscriptFileError("");
    if (!file.name.toLowerCase().endsWith(".txt") && file.type !== "text/plain") {
      setTranscriptFileError("テキストファイル（.txt）のみ読み込めます。");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const content = String(reader.result || "");
      set({ transcript: draft.transcript ? draft.transcript + "\n" + content : content });
    };
    reader.onerror = () => setTranscriptFileError("ファイルの読み込みに失敗しました。");
    reader.readAsText(file, "UTF-8");
  };

  const cleanTranscript = async () => {
    setTranscriptCleanLoading(true);
    setTranscriptCleanError("");
    try {
      const res = await fetch("/api/transcript-clean", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transcript: draft.transcript }),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || "添削に失敗しました");
      set({ transcript: data.text });
    } catch (e) {
      setTranscriptCleanError("添削に失敗しました：" + (e.message || "不明なエラー"));
    } finally {
      setTranscriptCleanLoading(false);
    }
  };

  // 「動画の文字起こし」欄（編集進行管理の先頭・①カット担当の上に表示する）
  const renderTranscriptField = () => (
    <Field label="動画の文字起こし（任意・AIキャプション生成にも使用されます）">
      <TextArea rows={3} value={draft.transcript} onChange={e => set({ transcript: e.target.value })} placeholder="完成した動画の文字起こしを貼り付け（なくても生成可）" disabled={!canEdit} />
      {canEdit && (
        <div className="flex items-center gap-2 flex-wrap mt-1.5">
          <label className="text-xs font-semibold px-3 py-1.5 rounded-lg border flex items-center gap-1.5 cursor-pointer" style={{ borderColor: "#DEDACD", color: "#5F5E5A" }}>
            <ClipboardList size={12} /> テキストファイルを読み込む
            <input type="file" accept=".txt,text/plain" className="hidden" onChange={handleTranscriptFile} />
          </label>
          {draft.transcript && (
            <button onClick={cleanTranscript} disabled={transcriptCleanLoading} className="text-xs font-semibold px-3 py-1.5 rounded-lg border flex items-center gap-1.5 disabled:opacity-50" style={{ borderColor: "#DEDACD", color: "#5F5E5A" }}>
              {transcriptCleanLoading ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />} {transcriptCleanLoading ? "添削中..." : "文章を添削"}
            </button>
          )}
        </div>
      )}
      {transcriptFileError && <p className="text-xs mt-1" style={{ color: "#A32D2D" }}>{transcriptFileError}</p>}
      {transcriptCleanError && <p className="text-xs mt-1" style={{ color: "#A32D2D" }}>{transcriptCleanError}</p>}
    </Field>
  );

  const genCaption = async () => {
    setGenLoading(true);
    setGenError("");
    try {
      const text = await callApi("/api/caption", {
        clientName: client?.companyName,
        clientBusiness: client?.business,
        theme: draft.theme,
        transcript: draft.transcript,
        instruction: draft.captionInstruction,
        pastCaptions,
      });
      let clean = text.trim();
      const suffix = buildHashtagSuffix();
      if (suffix) clean = clean + "\n\n" + suffix;
      const historyEntry = { id: uid("cap"), text: clean, createdAt: Date.now() };
      set({ caption: clean, captionHistory: [historyEntry, ...(draft.captionHistory || [])] });
    } catch (e) {
      setGenError("キャプション生成に失敗しました：" + (e.message || "不明なエラー"));
    } finally {
      setGenLoading(false);
    }
  };

  const applyHashtagsToCaption = () => {
    const suffix = buildHashtagSuffix();
    if (!suffix) return;
    const lines = (draft.caption || "").split("\n");
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    const isSingleHashtag = (line) => {
      const t = line.trim();
      return t.length > 0 && t.startsWith("#") && !t.slice(1).includes("#") && t.split(/\s+/).length === 1;
    };
    while (lines.length && isSingleHashtag(lines[lines.length - 1])) lines.pop();
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    const newCaption = [...lines, "", suffix].join("\n");
    set({ caption: newCaption });
  };

  const [copied, setCopied] = useState(false);
  const copyCaption = async () => {
    try {
      await navigator.clipboard.writeText(draft.caption || "");
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      setGenError("コピーに失敗しました。手動で選択してコピーしてください。");
    }
  };

  const applyHistoryCaption = (text) => set({ caption: text });
  const deleteHistoryCaption = (id) => set({ captionHistory: (draft.captionHistory || []).filter(h => h.id !== id) });

  const toggleCheck = (key) => update({ checklist: { ...(reel.checklist || emptyChecklist()), [key]: !((reel.checklist || {})[key]) } });
  const toggleCheckAll = () => {
    const cur = reel.checklist || emptyChecklist();
    const allChecked = CHECKLIST_ITEMS.every(item => cur[item.key]);
    const next = { ...cur };
    CHECKLIST_ITEMS.forEach(item => { next[item.key] = !allChecked; });
    update({ checklist: next });
  };
  const setCheckMemo = (memo) => update({ checklist: { ...(reel.checklist || emptyChecklist()), memo } });
  const [checkSubmitError, setCheckSubmitError] = useState("");
  const submitCheck = () => {
    if (reel.checkSubmitted) {
      // すでに提出済みの場合は「チェック中」に戻す
      update({ checkSubmitted: false, checkSubmittedAt: null, completedStages: Math.min(reel.completedStages, 3), clientConfirmed: false, clientConfirmedAt: null });
      return;
    }
    if (!canSubmitCheck(reel)) {
      setCheckSubmitError(
        !reel.editorSecondaryId ? "チェック担当者が指定されていません"
        : ((reel.videoFormat || "fixed") === "creative" && !reel.creativeTier) ? "クリエイティブの尺区分（A／B／C）を選択してください"
        : "①カット・②初稿が完了してから提出してください"
      );
      return;
    }
    setCheckSubmitError("");
    update({ checkSubmitted: true, checkSubmittedAt: new Date().toISOString(), completedStages: Math.max(reel.completedStages, 4) });
  };
  const checklist = reel.checklist || emptyChecklist();
  const checkedCount = CHECKLIST_ITEMS.filter(i => checklist[i.key]).length;

  useEffect(() => {
    if (!dirty) return;
    const handler = (e) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  const requestClose = () => {
    if (dirty) {
      const proceed = window.confirm("保存されていない変更があります。\n「OK」で保存せずに閉じる、「キャンセル」で編集を続けます。\n（変更を保存するにはキャンセルを押してから「保存する」ボタンを押してください）");
      if (!proceed) return;
      setDraft(reel);
      setDirty(false);
    }
    setExpanded(false);
  };
  const requestToggleExpanded = () => {
    if (expanded) requestClose();
    else setExpanded(true);
  };

  return (
    <div ref={cardRef} className="rounded-2xl border overflow-hidden" style={{ borderColor: "#DEDACD", background: "#fff" }}>
      <div className="p-2 cursor-pointer" onClick={requestToggleExpanded}>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            {showClient && <p className="text-[10px] font-semibold truncate leading-tight" style={{ color: "#D6248A" }}>{client?.companyName || "クライアント不明"} ・ {monthLabel(reel.yearMonth)}</p>}
            <p className="text-[13px] font-bold break-words leading-tight">{number ? `No.${number} ・ ` : ""}{reel.rush && "🔥 "}{reel.theme || "（テーマ未設定）"}</p>
            <div className="flex items-center gap-1 flex-wrap mt-0.5">
              <p className="text-[11px] truncate leading-tight" style={{ color: "#8B897F" }}>{reel.editInstructions || "編集指示未入力"}</p>
              <DeadlineBadges reel={reel} />
              <Pipeline compact completedStages={reel.completedStages} onAdvance={null} onRegress={null} />
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {reel.rush && <Badge tone="red">🔥</Badge>}
            {(reel.videoFormat || "fixed") !== "fixed" && <Badge tone="purple">{reelCheckCategoryLabel(reel)}</Badge>}
            {reel.assignedStaffId && <Badge tone="gray">{users.find(u => u.id === reel.assignedStaffId)?.name || "担当者"}</Badge>}
            {reel.completedStages >= 5 && <Badge tone="teal">投稿済み</Badge>}
            <ChevronRight size={14} style={{ transform: expanded ? "rotate(90deg)" : "none", transition: "transform .15s" }} />
          </div>
        </div>

        <div className="rounded-lg mt-1 p-1 flex items-center gap-0.5 flex-wrap" style={{ background: "#F4F2EA" }}>
          {[
            { label: "①カット", assigneeId: reel.cutEditorId, done: reel.cutDone, toggle: toggleCutDone, canToggle: reel.cutDone || canToggleCut() },
            { label: "②初稿", assigneeId: reel.draftAssigneeId, done: reel.draftDone, toggle: toggleDraftDone, canToggle: reel.draftDone || canToggleDraft() },
            { label: "③チェック", assigneeId: reel.editorSecondaryId, done: reel.checkSubmitted, toggle: submitCheck, canToggle: reel.checkSubmitted || canSubmitCheck(reel) },
            { label: "④投稿", readOnly: true, done: reel.completedStages >= 5, assigneeId: reel.postAssigneeId, extra: reel.completedStages >= 5 && reel.postedDate ? reel.postedDate : "" },
          ].map((t, i, arr) => {
            const person = users.find(u => u.id === t.assigneeId) || (t.assigneeId === AI_STAFF_ID ? { name: "AI社員" } : null);
            const tone = t.done ? "teal" : person ? "amber" : "gray";
            const toneStyle = { teal: { background: "#D6F0EA", color: "#0E6B57" }, amber: { background: "#FCEEDB", color: "#854F0B" }, gray: { background: "#F0EEE7", color: "#8B897F" } }[tone];
            const canToggle = t.readOnly ? false : t.canToggle;
            const disabledReason = t.readOnly ? "他の項目から自動的に反映されます" : !t.assigneeId ? "担当者が割り当てられていません" : !t.done && !canToggle ? "前の工程がまだ完了していません" : "";
            return (
              <React.Fragment key={t.label}>
                <button
                  type="button"
                  disabled={t.readOnly || !canEdit || !canToggle}
                  title={t.readOnly ? disabledReason : !canEdit ? "" : disabledReason || "クリックで完了・未完了を切り替え"}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (t.readOnly || !canEdit || !canToggle) return;
                    t.toggle();
                  }}
                  className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full flex items-center gap-0.5 leading-tight"
                  style={{ ...toneStyle, cursor: !t.readOnly && canEdit && canToggle ? "pointer" : "default", opacity: t.readOnly ? 1 : !canEdit || (!t.done && !canToggle) ? 0.5 : 1 }}
                >
                  {t.done ? <CircleCheck size={10} /> : <Circle size={10} />} {t.label}{person ? `：${person.name}` : t.readOnly ? "" : "：未割当"}{t.extra ? `（${t.extra}）` : ""}
                </button>
                {i < arr.length - 1 && <span style={{ color: "#C4C2B8", fontSize: 10 }}>→</span>}
              </React.Fragment>
            );
          })}
        </div>
      </div>

      {expanded && (
        <div className="px-4 pb-4 pt-1 border-t" style={{ borderColor: "#EFEDE4" }} onClick={e => e.stopPropagation()}>
          {canEdit && (
            confirmDelete ? (
              <div className="rounded-xl p-2.5 my-2 flex items-center justify-between gap-2 flex-wrap" style={{ background: "#FCEBEB", border: "1px solid #A32D2D" }}>
                <span className="text-xs font-semibold" style={{ color: "#A32D2D" }}>本当にこの動画を削除しますか？（元に戻せません）</span>
                <div className="flex items-center gap-2">
                  <button onClick={() => onDelete(reel.id)} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white" style={{ background: "#A32D2D" }}>本当に削除する</button>
                  <button onClick={() => setConfirmDelete(false)} className="text-xs font-semibold" style={{ color: "#8B897F" }}>キャンセル</button>
                </div>
              </div>
            ) : (
              <button onClick={() => setConfirmDelete(true)} className="text-xs font-semibold flex items-center gap-1 my-2 px-3 py-1.5 rounded-lg" style={{ color: "#A32D2D", background: "#FCEBEB" }}>
                <Trash2 size={13} /> この動画を削除
              </button>
            )
          )}
          {canEdit && (
            <div className="rounded-xl p-3 my-2" style={{ background: "#FBE4F1" }}>
              <button onClick={() => setShowVoiceInput(s => !s)} className="w-full flex items-center justify-between text-left">
                <span className="text-xs font-bold flex items-center gap-1.5" style={{ color: "#96185E" }}><Sparkles size={13} /> 音声で入力する</span>
                <ChevronRight size={14} color="#96185E" style={{ transform: showVoiceInput ? "rotate(90deg)" : "none", transition: "transform .15s" }} />
              </button>
              {showVoiceInput && (
                <>
                  <p className="text-[11px] mb-2 mt-1" style={{ color: "#96185E" }}>マイクに向かって話すと、内容をAIが読み取り「テーマ」「編集指示」「台本」「動画概要メモ」に自動で振り分けます（対応ブラウザ：Chrome推奨）。</p>
                  <div className="flex items-center gap-2 flex-wrap">
                    {!recording ? (
                      <button onClick={startRecording} disabled={!voiceSupported} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 disabled:opacity-50" style={{ background: "#D6248A" }}>
                        🎙️ 録音を開始
                      </button>
                    ) : (
                      <button onClick={stopRecording} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 animate-pulse" style={{ background: "#A32D2D" }}>
                        ⏹ 録音を停止（話し終えたら押してください）
                      </button>
                    )}
                    {voiceTranscript && !recording && (
                      <button onClick={applyVoiceInput} disabled={voiceLoading} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 disabled:opacity-50" style={{ background: "#16171B" }}>
                        {voiceLoading ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />} {voiceLoading ? "振り分け中..." : "内容を各項目に反映"}
                      </button>
                    )}
                  </div>
                  {!voiceSupported && <p className="text-[11px] mt-1" style={{ color: "#A32D2D" }}>お使いのブラウザは音声入力に対応していません。Chromeでのご利用をお試しください。</p>}
                  {voiceTranscript && (
                    <div className="mt-2 p-2 rounded-lg text-xs" style={{ background: "#fff", color: "#5F5E5A", lineHeight: 1.6 }}>
                      {voiceTranscript}
                    </div>
                  )}
                  {voiceError && <p className="text-xs mt-1" style={{ color: "#A32D2D" }}>{voiceError}</p>}
                  {voiceFilledFields && (
                    <p className="text-[11px] mt-1" style={{ color: "#96185E" }}>反映しました（{voiceFilledFields.join("・")}）。内容を確認し、「保存する」を押してください。</p>
                  )}
                </>
              )}
            </div>
          )}

          {dirty && canEdit && (
            <div className="rounded-xl p-2.5 mb-2 flex items-center justify-between gap-2" style={{ background: "#FBE4F1", border: "1px solid #D6248A" }}>
              <span className="text-xs font-semibold" style={{ color: "#96185E" }}>未保存の変更があります</span>
              <ConfirmButton onConfirm={saveDraft} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white" style={{ background: "#16171B" }}>保存する</ConfirmButton>
            </div>
          )}

          <div className="grid md:grid-cols-2 gap-x-4">
            <Field label="登録日">
              <TextInput
                type="date"
                value={draft.createdAt ? draft.createdAt.slice(0, 10) : ""}
                onChange={e => {
                  const d = e.target.value;
                  if (!d) return;
                  const prevTime = draft.createdAt ? draft.createdAt.slice(11, 19) : new Date().toTimeString().slice(0, 8);
                  set({ createdAt: new Date(`${d}T${prevTime}`).toISOString() });
                }}
                disabled={!canEdit}
                style={{ width: 160 }}
              />
            </Field>
            <Field label="テーマ"><TextInput value={draft.theme} onChange={e => set({ theme: e.target.value })} disabled={!canEdit} /></Field>
            <Field label="動画タイプ">
              <div className="flex items-center gap-2 flex-wrap">
                {VIDEO_FORMAT_OPTIONS.map(opt => (
                  <label key={opt.key} className="flex items-center gap-1.5 text-xs font-semibold cursor-pointer px-2.5 py-1.5 rounded-lg" style={{ background: (draft.videoFormat || "fixed") === opt.key ? "#FBE4F1" : "#F4F2EA", color: (draft.videoFormat || "fixed") === opt.key ? "#D6248A" : "#5F5E5A" }}>
                    <input type="radio" name={`videoFormat-${reel.id}`} checked={(draft.videoFormat || "fixed") === opt.key} onChange={() => canEdit && set({ videoFormat: opt.key, ...(opt.key === "fixed" ? { creativeTier: "" } : {}) })} disabled={!canEdit} />
                    {opt.label}
                  </label>
                ))}
              </div>
              {(draft.videoFormat || "fixed") === "creative" && (
                <p className="text-[10px] mt-1" style={{ color: "#A9A79C" }}>尺区分（A／B／C）は③チェック完了時にディレクターが判定して設定します。</p>
              )}
            </Field>
            <Field label="編集単価（任意・この案件専用の報酬を直接指定する場合に入力）">
              <div className="grid sm:grid-cols-2 gap-2">
                {EDITOR_STAGES.map(stage => (
                  <div key={stage.key}>
                    <p className="text-[10px] mb-0.5" style={{ color: "#8B897F" }}>{stage.label}</p>
                    <TextInput type="number" value={draft[stage.projectRateKey] || ""} onChange={e => set({ [stage.projectRateKey]: e.target.value })} disabled={!canEdit} placeholder="円" />
                  </div>
                ))}
              </div>
              <p className="text-[10px] mt-1" style={{ color: "#A9A79C" }}>未入力の場合は、経理管理の「報酬単価設定」ページで設定した単価がそのまま適用されます（報酬単価設定ページでも、この案件専用の単価を後から設定・変更できます）。AI社員が担当した工程は報酬が発生しません。</p>
            </Field>
            <Field label="保存先URL">
              <TextInput value={draft.driveUrl} onChange={e => set({ driveUrl: e.target.value })} placeholder="https://drive.google.com/..." disabled={!canEdit} />
              {draft.driveUrl && (
                <a href={draft.driveUrl} target="_blank" rel="noreferrer" className="mt-1.5 flex items-center justify-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border" style={{ borderColor: "#DEDACD", color: "#5F5E5A" }}>
                  <Link2 size={13} /> 保存先URLを開く
                </a>
              )}
            </Field>
            <Field label="チェック提出期限"><TextInput type="date" value={draft.deadline || ""} onChange={e => set({ deadline: e.target.value })} disabled={!canEdit} /></Field>
            <Field label="投稿予定日"><TextInput type="date" value={draft.postPlanDate || ""} onChange={e => set({ postPlanDate: e.target.value })} disabled={!canEdit} /></Field>
          </div>

          <div className="rounded-xl p-3 my-2" style={{ background: "#fff", border: "1px solid #EFEDE4" }}>
            <button
              type="button"
              onClick={() => setShowShootDetail(s => !s)}
              className="w-full flex items-center justify-between mb-2"
            >
              <p className="text-xs font-bold flex items-center gap-1.5"><Camera size={13} color="#854F0B" /> 撮影・編集指示</p>
              {reel.completedStages >= 2 && (
                <span className="flex items-center gap-1.5">
                  <Badge tone="teal">編集指示完了</Badge>
                  <ChevronRight size={13} color="#854F0B" style={{ transform: (showShootDetail || reel.completedStages < 2) ? "rotate(90deg)" : "none", transition: "transform .15s" }} />
                </span>
              )}
            </button>
            {reel.completedStages >= 2 && !showShootDetail && (
              <div className="text-xs mb-1" style={{ color: "#8B897F" }}>
                <p>担当撮影者：{shooters.find(u => u.id === reel.assignedStaffId)?.name || "未割当"}</p>
                <p className="mt-0.5 font-semibold" style={{ color: "#5F5E5A" }}>編集指示：</p>
                <p className="whitespace-pre-wrap line-clamp-3" style={{ color: "#16171B", lineHeight: 1.6 }}>{reel.editInstructions || "未入力"}</p>
                {reel.referenceVideoUrl && (
                  <a href={reel.referenceVideoUrl} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()} className="inline-flex items-center gap-1 mt-1 text-[11px] font-semibold px-2 py-1 rounded-lg" style={{ background: "#F1E9FB", color: "#6B3FA0" }}>
                    <Link2 size={11} /> 参考動画を見る
                  </a>
                )}
              </div>
            )}
            {(showShootDetail || reel.completedStages < 2) && (
            <>
            <Field label="担当撮影者">
              <select value={reel.assignedStaffId || ""} onChange={e => update({ assignedStaffId: e.target.value })} disabled={!canEdit} className={inputCls} style={inputStyle}>
                <option value="">未割り当て</option>
                {shooters.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
              </select>
            </Field>
            <Field label="撮影単価（任意・この案件1件分の報酬を直接指定する場合に入力。経理管理へ反映されます）">
              <TextInput type="number" value={draft.shootUnitPay || ""} onChange={e => set({ shootUnitPay: e.target.value })} disabled={!canEdit} placeholder="例：5000（円）" />
              <p className="text-[10px] mt-1" style={{ color: "#A9A79C" }}>未入力の場合は、経理管理の「報酬単価設定」ページで設定した単価がそのまま適用されます。経理管理側では反映後の金額を手動で編集することもできます。</p>
              {canEdit && (
                <div className="flex justify-end mt-1.5">
                  <button
                    type="button"
                    onClick={() => update({ completedStages: reel.completedStages >= 1 ? Math.min(reel.completedStages, 0) : Math.max(reel.completedStages, 1) })}
                    className="text-xs px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 shrink-0 font-semibold"
                    style={{ background: reel.completedStages >= 1 ? "#0E90B8" : "#D6248A" }}
                    title="撮影完了の切り替え"
                  >
                    {reel.completedStages >= 1 ? <CircleCheck size={14} /> : <Circle size={14} />} {reel.completedStages >= 1 ? "完了" : "未完了（クリックで完了）"}
                  </button>
                </div>
              )}
            </Field>
            <Field label="編集指示">
              {reel.completedStages >= 2 ? (
                // 編集指示が確定した後は、編集する人が読みやすいように、折り返しを保ったまま整形して表示する
                <div className="text-sm whitespace-pre-wrap rounded-lg p-2.5" style={{ background: "#FAF8F3", color: "#16171B", lineHeight: 1.7, border: "1px solid #EFEDE4" }}>
                  {reel.editInstructions || "未入力"}
                </div>
              ) : (
                <div className="flex items-start gap-1">
                  <TextArea rows={2} value={draft.editInstructions} onChange={e => set({ editInstructions: e.target.value })} disabled={!canEdit} />
                  <VoiceInputButton
                    disabled={!canEdit}
                    onResult={(text) => {
                      const cur = draft.editInstructions || "";
                      set({ editInstructions: cur ? `${cur} ${text}` : text });
                    }}
                  />
                </div>
              )}
              {canEdit && reel.completedStages < 2 && pastInstructions && pastInstructions.length > 0 && (
                <select
                  value=""
                  onChange={e => { if (e.target.value) set({ editInstructions: e.target.value }); }}
                  className={inputCls}
                  style={{ ...inputStyle, marginTop: 4, fontSize: 11 }}
                >
                  <option value="">過去の編集指示から選んで入力（直近{pastInstructions.length}件）</option>
                  {pastInstructions.map((text, i) => (
                    <option key={i} value={text}>{text.length > 40 ? text.slice(0, 40) + "…" : text}</option>
                  ))}
                </select>
              )}
              {canEdit && (
                <div className="flex justify-end mt-1">
                  {reel.completedStages < 2 ? (
                    <button
                      onClick={() => update({ completedStages: Math.max(reel.completedStages, 2), editInstructions: draft.editInstructions })}
                      disabled={!draft.editInstructions?.trim()}
                      className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white disabled:opacity-40"
                      style={{ background: "#D6248A" }}
                    >
                      編集指示をする
                    </button>
                  ) : reel.completedStages === 2 ? (
                    <button
                      onClick={() => update({ completedStages: 1 })}
                      className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1"
                      style={{ background: "#0E90B8" }}
                    >
                      <CircleCheck size={13} /> 編集指示完了（クリックで編集し直す）
                    </button>
                  ) : (
                    <Badge tone="teal">編集指示完了</Badge>
                  )}
                </div>
              )}
            </Field>
            <Field label="参考動画URL（任意・参考になるショート動画があれば）">
              <TextInput value={draft.referenceVideoUrl || ""} onChange={e => set({ referenceVideoUrl: e.target.value })} placeholder="https://www.tiktok.com/... など" disabled={!canEdit} />
              {draft.referenceVideoUrl && (
                <a href={draft.referenceVideoUrl} target="_blank" rel="noreferrer" className="mt-1.5 flex items-center justify-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border" style={{ borderColor: "#DEDACD", color: "#5F5E5A" }}>
                  <Link2 size={13} /> 参考動画を開く
                </a>
              )}
            </Field>
            <Field label="台本（任意）"><TextArea rows={2} value={draft.script} onChange={e => set({ script: e.target.value })} disabled={!canEdit} /></Field>
            <label className="flex items-center gap-2 text-sm font-semibold px-3 py-2 rounded-lg cursor-pointer" style={{ background: reel.rush ? "#FCEBEB" : "#F4F2EA", color: reel.rush ? "#A32D2D" : "#5F5E5A", border: reel.rush ? "1px solid #F0A5A5" : "1px solid transparent" }}>
              <input type="checkbox" checked={!!reel.rush} onChange={e => canEdit && update({ rush: e.target.checked })} disabled={!canEdit} />
              🔥 即納案件（納期が短い）
            </label>
            </>
            )}
          </div>

          <div className="rounded-xl p-3 my-2" style={{ background: "#FAF8F3" }}>
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs font-bold flex items-center gap-1.5"><Scissors size={13} color="#0E90B8" /> 編集進行管理</p>
            </div>
            <div className="space-y-2">
              {(() => {
                const sched = roleSchedule.cut || savedRoleSchedule("cut");
                const done = !!reel.cutDone;
                const canToggle = canToggleCut();
                return (
                  <div className="rounded-lg p-2" style={{ background: "#fff", border: done ? "1px solid #0E90B8" : "1px solid #EFEDE4" }}>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-semibold shrink-0" style={{ width: 96, color: "#5F5E5A" }}>①カット担当</span>
                      <select value={reel.cutEditorId || ""} onChange={e => update({ cutEditorId: e.target.value })} disabled={!canEdit} className={inputCls} style={{ ...inputStyle, flex: 1, minWidth: 120 }}>
                        <option value="">未割り当て</option>
                        {cutDraftAssigneeOptions.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                      </select>
                    </div>
                    <div className="flex justify-end mt-1.5">
                      <button
                        type="button"
                        disabled={!canEdit || !canToggle}
                        title={!reel.cutEditorId ? "担当者を割り当ててください" : ""}
                        onClick={toggleCutDone}
                        className="text-xs px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 shrink-0 font-semibold disabled:opacity-40"
                        style={{ background: done ? "#0E90B8" : canToggle ? "#D6248A" : "#C4C2B8" }}
                      >
                        {done ? <CircleCheck size={14} /> : <Circle size={14} />} {done ? "完了" : !reel.cutEditorId ? "担当者未割当" : "未完了（クリックで完了）"}
                      </button>
                    </div>
                    {canEdit && reel.cutEditorId && (
                      <div className="flex items-center gap-1.5 flex-wrap mt-1.5 pt-1.5" style={{ borderTop: "1px dashed #EFEDE4" }}>
                        <span className="text-[10px] shrink-0" style={{ color: "#A9A79C" }}>稼働日時（カレンダー登録・再登録）</span>
                        <TextInput type="date" value={sched.startDate} onChange={e => setRoleScheduleField("cut", { startDate: e.target.value })} title="開始日" style={{ width: 115, fontSize: 11 }} />
                        <span className="text-[10px]" style={{ color: "#8B897F" }}>〜</span>
                        <TextInput type="date" value={sched.endDate} onChange={e => setRoleScheduleField("cut", { endDate: e.target.value })} title="終了日（省略可）" style={{ width: 115, fontSize: 11 }} />
                        <TextInput type="time" step={600} value={sched.startTime} onChange={e => setRoleScheduleField("cut", { startTime: e.target.value })} style={{ width: 95, fontSize: 11 }} />
                        <span className="text-[10px]" style={{ color: "#8B897F" }}>〜</span>
                        <TextInput type="time" step={600} value={sched.endTime} onChange={e => setRoleScheduleField("cut", { endTime: e.target.value })} style={{ width: 95, fontSize: 11 }} />
                        <VoiceScheduleButton onResult={(fields) => setRoleScheduleField("cut", fields)} />
                        <button
                          type="button"
                          disabled={!sched.startDate}
                          onClick={() => {
                            const endDate = sched.endDate || sched.startDate;
                            syncRoleCalendar(setCalendarEvents, reel.id, "cut", reel.cutEditorId, sched.startDate, endDate, sched.startTime, sched.endTime);
                            clearRoleScheduleOverride("cut");
                          }}
                          className="text-[11px] font-semibold px-2 py-1 rounded-lg text-white disabled:opacity-40"
                          style={{ background: "#0E90B8" }}
                        >
                          予定を登録
                        </button>
                      </div>
                    )}
                    <div className="mt-1.5 pt-1.5" style={{ borderTop: "1px dashed #EFEDE4" }}>
                      <p className="text-[10px] mb-0.5" style={{ color: "#A9A79C" }}>コメント・申し送り <span style={{ color: "#0E90B8", fontWeight: 600 }}>（{assigneeNote(reel.cutEditorId)}）</span></p>
                      <div className="flex items-start gap-1">
                        <TextArea rows={2} value={draft.cutComment || ""} onChange={e => set({ cutComment: e.target.value })} disabled={!canEdit} placeholder="意図・注意点・引き継ぎ事項など" style={{ fontSize: 12 }} />
                        <VoiceInputButton
                          disabled={!canEdit}
                          onResult={(text) => {
                            const cur = draft.cutComment || "";
                            set({ cutComment: cur ? `${cur} ${text}` : text });
                          }}
                        />
                      </div>
                    </div>
                  </div>
                );
              })()}

              {(() => {
                const sched = roleSchedule.draft || savedRoleSchedule("draft");
                const done = !!reel.draftDone;
                const canToggle = canToggleDraft();
                return (
                  <div className="rounded-lg p-2" style={{ background: "#fff", border: done ? "1px solid #0E90B8" : "1px solid #EFEDE4" }}>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-semibold shrink-0" style={{ width: 96, color: "#5F5E5A" }}>②初稿担当</span>
                      <select value={reel.draftAssigneeId || ""} onChange={e => update({ draftAssigneeId: e.target.value })} disabled={!canEdit || !reel.cutDone} className={inputCls} style={{ ...inputStyle, flex: 1, minWidth: 120 }}>
                        <option value="">未割り当て</option>
                        {cutDraftAssigneeOptions.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                      </select>
                    </div>
                    {!reel.cutDone && (
                      <p className="text-[11px] mt-1" style={{ color: "#A9A79C" }}>①カットが完了してから割り当て・完了にできます</p>
                    )}
                    <div className="flex justify-end mt-1.5">
                      <button
                        type="button"
                        disabled={!canEdit || !canToggle}
                        title={!reel.cutDone ? "①カットが完了してから完了にできます" : !reel.draftAssigneeId ? "担当者を割り当ててください" : ""}
                        onClick={toggleDraftDone}
                        className="text-xs px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 shrink-0 font-semibold disabled:opacity-40"
                        style={{ background: done ? "#0E90B8" : canToggle ? "#D6248A" : "#C4C2B8" }}
                      >
                        {done ? <CircleCheck size={14} /> : <Circle size={14} />} {done ? "完了" : !reel.draftAssigneeId ? "担当者未割当" : "未完了（クリックで完了）"}
                      </button>
                    </div>
                    {canEdit && reel.draftAssigneeId && (
                      <div className="flex items-center gap-1.5 flex-wrap mt-1.5 pt-1.5" style={{ borderTop: "1px dashed #EFEDE4" }}>
                        <span className="text-[10px] shrink-0" style={{ color: "#A9A79C" }}>稼働日時（カレンダー登録・再登録）</span>
                        <TextInput type="date" value={sched.startDate} onChange={e => setRoleScheduleField("draft", { startDate: e.target.value })} title="開始日" style={{ width: 115, fontSize: 11 }} />
                        <span className="text-[10px]" style={{ color: "#8B897F" }}>〜</span>
                        <TextInput type="date" value={sched.endDate} onChange={e => setRoleScheduleField("draft", { endDate: e.target.value })} title="終了日（省略可）" style={{ width: 115, fontSize: 11 }} />
                        <TextInput type="time" step={600} value={sched.startTime} onChange={e => setRoleScheduleField("draft", { startTime: e.target.value })} style={{ width: 95, fontSize: 11 }} />
                        <span className="text-[10px]" style={{ color: "#8B897F" }}>〜</span>
                        <TextInput type="time" step={600} value={sched.endTime} onChange={e => setRoleScheduleField("draft", { endTime: e.target.value })} style={{ width: 95, fontSize: 11 }} />
                        <VoiceScheduleButton onResult={(fields) => setRoleScheduleField("draft", fields)} />
                        <button
                          type="button"
                          disabled={!sched.startDate}
                          onClick={() => {
                            const endDate = sched.endDate || sched.startDate;
                            syncRoleCalendar(setCalendarEvents, reel.id, "draft", reel.draftAssigneeId, sched.startDate, endDate, sched.startTime, sched.endTime);
                            clearRoleScheduleOverride("draft");
                          }}
                          className="text-[11px] font-semibold px-2 py-1 rounded-lg text-white disabled:opacity-40"
                          style={{ background: "#0E90B8" }}
                        >
                          予定を登録
                        </button>
                      </div>
                    )}
                    <div className="mt-1.5 pt-1.5" style={{ borderTop: "1px dashed #EFEDE4" }}>
                      {renderTranscriptField()}
                    </div>
                    <div className="mt-1.5 pt-1.5" style={{ borderTop: "1px dashed #EFEDE4" }}>
                      <button onClick={() => setShowCaptionDetail(s => !s)} className="w-full flex items-center justify-between">
                        <span className="text-[11px] font-semibold flex items-center gap-1.5" style={{ color: "#D6248A" }}><Sparkles size={12} /> キャプション作成</span>
                        <ChevronRight size={13} color="#D6248A" style={{ transform: showCaptionDetail ? "rotate(90deg)" : "none", transition: "transform .15s" }} />
                      </button>
                      {showCaptionDetail && (
                      <div className="mt-1.5">
                      <Field label="指示文（キャプション生成時にAIに伝える指示）">
                        <div className="flex items-start gap-1">
                          <TextArea rows={2} value={draft.captionInstruction || ""} onChange={e => set({ captionInstruction: e.target.value })} placeholder="例：親しみやすい口調で、絵文字を多めに使ってください" disabled={!canEdit} />
                          <VoiceInputButton
                            disabled={!canEdit}
                            onResult={(text) => {
                              const cur = draft.captionInstruction || "";
                              set({ captionInstruction: cur ? `${cur} ${text}` : text });
                            }}
                          />
                        </div>
                        {canEdit && pastCaptionInstructions && pastCaptionInstructions.length > 0 && (
                          <select
                            value=""
                            onChange={e => { if (e.target.value) set({ captionInstruction: e.target.value }); }}
                            className={inputCls}
                            style={{ ...inputStyle, marginTop: 4, fontSize: 11 }}
                          >
                            <option value="">過去の指示文から選んで入力（直近{pastCaptionInstructions.length}件）</option>
                            {pastCaptionInstructions.map((text, i) => (
                              <option key={i} value={text}>{text.length > 40 ? text.slice(0, 40) + "…" : text}</option>
                            ))}
                          </select>
                        )}
                      </Field>
                      <p className="text-[11px] mb-2" style={{ color: "#A9A79C" }}>
                        指定ハッシュタグ：{[client?.hashtag1, client?.hashtag2, client?.hashtag3].filter(Boolean).join(" ") || "未設定（クライアント情報の編集画面から設定できます）"}
                      </p>
                      <div className="flex items-center gap-2">
                        {canEdit && (
                          <button onClick={genCaption} disabled={genLoading} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 disabled:opacity-50" style={{ background: "#D6248A" }}>
                            {genLoading ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />} {genLoading ? "生成中..." : (draft.caption ? "AIで再生成" : "AIでキャプションを生成")}
                          </button>
                        )}
                        {canEdit && draft.caption && (
                          <button onClick={applyHashtagsToCaption} className="text-xs font-semibold px-3 py-1.5 rounded-lg border" style={{ borderColor: "#DEDACD", color: "#5F5E5A" }}>
                            指定ハッシュタグを末尾に反映
                          </button>
                        )}
                      </div>
                      {genError && <p className="text-xs mt-1" style={{ color: "#A32D2D" }}>{genError}</p>}
                      <Field label="キャプション">
                        <TextArea rows={4} value={draft.caption} onChange={e => set({ caption: e.target.value })} disabled={!canEdit} />
                        {draft.caption && (
                          <button onClick={copyCaption} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 mt-1.5" style={{ background: copied ? "#0E90B8" : "#16171B" }}>
                            {copied ? <CircleCheck size={12} /> : <Copy size={12} />} {copied ? "コピーしました" : "キャプションをコピー"}
                          </button>
                        )}
                      </Field>
                      {(draft.captionHistory || []).length > 0 && (
                        <button onClick={() => setShowHistory(s => !s)} className="text-xs font-semibold" style={{ color: "#5F5E5A" }}>
                          生成履歴を見る（{draft.captionHistory.length}件）{showHistory ? " ▲" : " ▼"}
                        </button>
                      )}
                      {showHistory && (
                        <div className="space-y-2 mt-2">
                          {(draft.captionHistory || []).map(h => (
                            <div key={h.id} className="rounded-lg p-2.5" style={{ background: "#FAF8F3", border: "1px solid #EFEDE4" }}>
                              <div className="flex items-center justify-between mb-1">
                                <span className="text-[11px]" style={{ color: "#8B897F" }}>{timeAgo(h.createdAt)}</span>
                                <div className="flex items-center gap-2">
                                  {canEdit && <button onClick={() => applyHistoryCaption(h.text)} className="text-[11px] font-semibold" style={{ color: "#D6248A" }}>この内容を使う</button>}
                                  {canEdit && <ConfirmButton onConfirm={() => deleteHistoryCaption(h.id)} className="text-[11px]" style={{ color: "#A32D2D" }}>削除</ConfirmButton>}
                                </div>
                              </div>
                              <p className="text-xs whitespace-pre-wrap" style={{ lineHeight: 1.6, color: "#5F5E5A" }}>{h.text}</p>
                            </div>
                          ))}
                        </div>
                      )}
                      </div>
                      )}
                    </div>
                    <div className="mt-1.5 pt-1.5" style={{ borderTop: "1px dashed #EFEDE4" }}>
                      <p className="text-[10px] mb-0.5" style={{ color: "#A9A79C" }}>コメント・申し送り <span style={{ color: "#0E90B8", fontWeight: 600 }}>（{assigneeNote(reel.draftAssigneeId)}）</span></p>
                      <div className="flex items-start gap-1">
                        <TextArea rows={2} value={draft.draftComment || ""} onChange={e => set({ draftComment: e.target.value })} disabled={!canEdit} placeholder="意図・注意点・引き継ぎ事項など" style={{ fontSize: 12 }} />
                        <VoiceInputButton
                          disabled={!canEdit}
                          onResult={(text) => {
                            const cur = draft.draftComment || "";
                            set({ draftComment: cur ? `${cur} ${text}` : text });
                          }}
                        />
                      </div>
                    </div>
                  </div>
                );
              })()}

              <div className="rounded-lg p-2" style={{ background: "#fff", border: reel.checkSubmitted ? "1px solid #0E90B8" : "1px solid #EFEDE4" }}>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-semibold shrink-0" style={{ width: 96, color: "#5F5E5A" }}>③チェック担当</span>
                  <select value={reel.editorSecondaryId || ""} onChange={e => update({ editorSecondaryId: e.target.value })} disabled={!canEdit} className={inputCls} style={{ ...inputStyle, flex: 1, minWidth: 120 }}>
                    <option value="">未割り当て</option>
                    {directors.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                </div>
                {canEdit && reel.editorSecondaryId && (() => {
                  const checkSched = roleSchedule.check || savedRoleSchedule("check");
                  return (
                    <div className="flex items-center gap-1.5 flex-wrap mt-1.5 pt-1.5" style={{ borderTop: "1px dashed #EFEDE4" }}>
                      <span className="text-[10px] shrink-0" style={{ color: "#A9A79C" }}>稼働日時（カレンダー登録・再登録）</span>
                      <TextInput type="date" value={checkSched.startDate} onChange={e => setRoleScheduleField("check", { startDate: e.target.value })} title="開始日" style={{ width: 115, fontSize: 11 }} />
                      <span className="text-[10px]" style={{ color: "#8B897F" }}>〜</span>
                      <TextInput type="date" value={checkSched.endDate} onChange={e => setRoleScheduleField("check", { endDate: e.target.value })} title="終了日（省略可）" style={{ width: 115, fontSize: 11 }} />
                      <TextInput type="time" step={600} value={checkSched.startTime} onChange={e => setRoleScheduleField("check", { startTime: e.target.value })} style={{ width: 95, fontSize: 11 }} />
                      <span className="text-[10px]" style={{ color: "#8B897F" }}>〜</span>
                      <TextInput type="time" step={600} value={checkSched.endTime} onChange={e => setRoleScheduleField("check", { endTime: e.target.value })} style={{ width: 95, fontSize: 11 }} />
                      <VoiceScheduleButton onResult={(fields) => setRoleScheduleField("check", fields)} />
                      <button
                        type="button"
                        disabled={!checkSched.startDate}
                        onClick={() => {
                          const endDate = checkSched.endDate || checkSched.startDate;
                          syncRoleCalendar(setCalendarEvents, reel.id, "check", reel.editorSecondaryId, checkSched.startDate, endDate, checkSched.startTime, checkSched.endTime);
                          clearRoleScheduleOverride("check");
                        }}
                        className="text-[11px] font-semibold px-2 py-1 rounded-lg text-white disabled:opacity-40"
                        style={{ background: "#0E90B8" }}
                      >
                        予定を登録
                      </button>
                    </div>
                  );
                })()}
                <div className="mt-2 pt-2" style={{ borderTop: "1px dashed #EFEDE4" }}>
                  <Field label="完成動画保存先URL（任意）">
                    <TextInput value={draft.finalVideoUrl || ""} onChange={e => set({ finalVideoUrl: e.target.value })} placeholder="https://drive.google.com/... など" disabled={!canEdit} />
                    {draft.finalVideoUrl && (
                      <a href={draft.finalVideoUrl} target="_blank" rel="noreferrer" className="mt-1.5 flex items-center justify-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border" style={{ borderColor: "#DEDACD", color: "#5F5E5A" }}>
                        <Link2 size={13} /> 完成動画を見る
                      </a>
                    )}
                  </Field>
                </div>
                {(reel.videoFormat || "fixed") === "creative" && (
                  <div className="mt-2 pt-2" style={{ borderTop: "1px dashed #EFEDE4" }}>
                    <Field label="尺区分（クリエイティブ・チェック完了前に判定して選択してください）">
                      <select value={reel.creativeTier || ""} onChange={e => update({ creativeTier: e.target.value })} disabled={!canEdit || reel.checkSubmitted} className={inputCls} style={inputStyle}>
                        <option value="">未判定</option>
                        {CREATIVE_TIER_OPTIONS.map(t => <option key={t.key} value={t.key}>{t.label}</option>)}
                      </select>
                    </Field>
                  </div>
                )}
                <div className="flex justify-end mt-1.5">
                  <button
                    type="button"
                    disabled={!canEdit || (!reel.checkSubmitted && !canSubmitCheck(reel))}
                    title={!reel.checkSubmitted && !canSubmitCheck(reel) ? (!reel.editorSecondaryId ? "チェック担当者を選択してください" : ((reel.videoFormat || "fixed") === "creative" && !reel.creativeTier) ? "クリエイティブの尺区分（A／B／C）を選択してください" : "①カット・②初稿が完了してから提出できます") : "クリックで完了・未完了を切り替え"}
                    onClick={submitCheck}
                    className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 shrink-0 disabled:opacity-40"
                    style={{ background: reel.checkSubmitted ? "#0E90B8" : "#D6248A" }}
                  >
                    {reel.checkSubmitted ? <CircleCheck size={14} /> : <Circle size={14} />} {reel.checkSubmitted ? "完了済み" : "未完了（クリックで完了）"}
                  </button>
                </div>
                {checkSubmitError && <p className="text-xs mt-1 text-right" style={{ color: "#A32D2D" }}>{checkSubmitError}</p>}
                <div className="mt-2 pt-2" style={{ borderTop: "1px dashed #EFEDE4" }}>
                  <button onClick={() => setShowCheckDetail(s => !s)} className="w-full flex items-center justify-between">
                    <span className="text-[11px] font-semibold flex items-center gap-1.5" style={{ color: "#0E90B8" }}><ClipboardList size={12} /> チェック詳細（チェック済み {checkedCount}/{CHECKLIST_ITEMS.length}）</span>
                    <ChevronRight size={13} color="#0E90B8" style={{ transform: showCheckDetail ? "rotate(90deg)" : "none", transition: "transform .15s" }} />
                  </button>
                  {showCheckDetail && (
                  <>
                  <div className="space-y-1.5 mt-1.5">
                    <label className="flex items-start gap-2 text-xs font-semibold cursor-pointer pb-1 mb-0.5" style={{ borderBottom: "1px dashed #EFEDE4", color: "#0E90B8" }}>
                      <input type="checkbox" checked={CHECKLIST_ITEMS.every(item => checklist[item.key])} onChange={() => canEdit && toggleCheckAll()} disabled={!canEdit} className="mt-0.5" />
                      <span>すべて選択</span>
                    </label>
                    {CHECKLIST_ITEMS.map((item, i) => (
                      <label key={item.key} className="flex items-start gap-2 text-xs cursor-pointer">
                        <input type="checkbox" checked={!!checklist[item.key]} onChange={() => canEdit && toggleCheck(item.key)} disabled={!canEdit} className="mt-0.5" />
                        <span>{i + 1}. {item.label}</span>
                      </label>
                    ))}
                  </div>
                  <Field label={`コメント・申し送り（${assigneeNote(reel.editorSecondaryId)}）`}>
                    <div className="flex items-start gap-1">
                      <TextArea rows={2} value={draft.checkComment || ""} onChange={e => set({ checkComment: e.target.value })} disabled={!canEdit} placeholder="意図・注意点・引き継ぎ事項など" />
                      <VoiceInputButton
                        disabled={!canEdit}
                        onResult={(text) => {
                          const cur = draft.checkComment || "";
                          set({ checkComment: cur ? `${cur} ${text}` : text });
                        }}
                      />
                    </div>
                  </Field>
                  </>
                  )}
                </div>
              </div>

              <div className="rounded-lg p-2" style={{ background: "#fff", border: reel.completedStages >= 5 ? "1px solid #0E90B8" : "1px solid #EFEDE4" }}>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-semibold shrink-0" style={{ width: 96, color: "#5F5E5A" }}>④投稿担当</span>
                  <select value={reel.postAssigneeId || ""} onChange={e => update({ postAssigneeId: e.target.value })} disabled={!canEdit} className={inputCls} style={{ ...inputStyle, flex: 1, minWidth: 120 }}>
                    <option value="">未割り当て</option>
                    {snsStaff.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                </div>
                {!reel.clientConfirmed && (
                  <p className="text-[11px] mt-1" style={{ color: "#A9A79C" }}>{reel.checkSubmitted ? "クライアントの確認が完了すると投稿完了にできます" : "③チェックが完了してから投稿準備に進めます"}</p>
                )}
                {canEdit && (
                  <div className="flex justify-end mt-1.5">
                    <button
                      type="button"
                      disabled={reel.completedStages < 5 && !(reel.clientConfirmed && reel.postAssigneeId)}
                      title={reel.completedStages >= 5 ? "もう一度押すと未投稿に戻せます" : !reel.clientConfirmed ? "クライアントの確認が完了してから投稿完了にできます" : !reel.postAssigneeId ? "④投稿担当を選択してから投稿完了にできます" : "クリックで完了・未完了を切り替え"}
                      onClick={() => update({ postedDate: draft.postedDate || new Date().toISOString().slice(0, 10), completedStages: reel.completedStages >= 5 ? 4 : 5 })}
                      className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 shrink-0 disabled:opacity-40"
                      style={{ background: reel.completedStages >= 5 ? "#0E90B8" : "#D6248A" }}
                    >
                      {reel.completedStages >= 5 ? <CircleCheck size={14} /> : <Circle size={14} />} {reel.completedStages >= 5 ? `完了（${reel.postedDate || "日付未設定"}）` : "未完了（クリックで完了）"}
                    </button>
                  </div>
                )}
                <div className="mt-2 pt-2" style={{ borderTop: "1px dashed #EFEDE4" }}>
                  <Field label="投稿日">
                    <TextInput type="date" value={draft.postedDate} onChange={e => set({ postedDate: e.target.value })} disabled={!canEdit} />
                  </Field>
                  <button onClick={() => setShowPostDetail(s => !s)} className="w-full flex items-center justify-between mt-1">
                    <span className="text-[11px] font-semibold flex items-center gap-1.5" style={{ color: "#D6248A" }}><Send size={12} /> 投稿詳細（各SNSのURL・再生数など）</span>
                    <ChevronRight size={13} color="#D6248A" style={{ transform: showPostDetail ? "rotate(90deg)" : "none", transition: "transform .15s" }} />
                  </button>
                  {showPostDetail && (
                  <div className="grid md:grid-cols-3 gap-x-4 mt-1.5">
                    {[
                      { key: "instagram", label: "Instagram" },
                      { key: "tiktok", label: "TikTok" },
                      { key: "youtube", label: "YouTube" },
                    ].map(sns => (
                      <div key={sns.key}>
                        <Field label={`${sns.label} 投稿URL`}>
                          <div className="flex gap-1">
                            <TextInput value={draft[sns.key + "Url"] || ""} onChange={e => set({ [sns.key + "Url"]: e.target.value })} placeholder="https://..." disabled={!canEdit} />
                            {draft[sns.key + "Url"] && (
                              <a href={draft[sns.key + "Url"]} target="_blank" rel="noreferrer" className="shrink-0 flex items-center justify-center px-2 rounded-lg border text-xs font-semibold" style={{ borderColor: "#DEDACD" }}>
                                開く
                              </a>
                            )}
                          </div>
                        </Field>
                        <div className="grid grid-cols-2 gap-2">
                          <Field label="再生数"><TextInput type="number" value={draft[sns.key + "Views"] || ""} onChange={e => set({ [sns.key + "Views"]: e.target.value })} disabled={!canEdit} /></Field>
                          <Field label="いいね数"><TextInput type="number" value={draft[sns.key + "Likes"] || ""} onChange={e => set({ [sns.key + "Likes"]: e.target.value })} disabled={!canEdit} /></Field>
                        </div>
                      </div>
                    ))}
                  </div>
                  )}
                </div>
              </div>
            </div>
          </div>

          <div className="rounded-xl p-3 flex items-center justify-between gap-2 flex-wrap" style={{ background: dirty ? "#FBE4F1" : "#FAF8F3", border: dirty ? "1px solid #D6248A" : "1px solid transparent" }}>
            <span className="text-xs font-semibold" style={{ color: dirty ? "#96185E" : "#8B897F" }}>
              {dirty ? "未保存の変更があります。下の「保存する」を押してください。" : justSaved ? "保存しました" : "変更するとここに保存ボタンが有効になります"}
            </span>
            {canEdit && (
              <ConfirmButton onConfirm={saveDraft} disabled={!dirty} className="text-sm font-semibold px-4 py-2 rounded-lg text-white disabled:opacity-40" style={{ background: "#16171B" }}>
                保存する
              </ConfirmButton>
            )}
          </div>
          <button onClick={requestClose} className="w-full text-sm font-semibold px-4 py-2 rounded-lg text-white mt-2 flex items-center justify-center gap-1.5" style={{ background: "#5F5E5A" }}>
            <ChevronRight size={15} style={{ transform: "rotate(-90deg)" }} /> 閉じる
          </button>

          {canEdit && (
            confirmDelete ? (
              <div className="flex items-center gap-2 mt-1">
                <button onClick={() => onDelete(reel.id)} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white" style={{ background: "#A32D2D" }}>本当に削除する</button>
                <button onClick={() => setConfirmDelete(false)} className="text-xs font-semibold" style={{ color: "#8B897F" }}>キャンセル</button>
              </div>
            ) : (
              <button onClick={() => setConfirmDelete(true)} className="text-xs font-semibold flex items-center gap-1 mt-1" style={{ color: "#A32D2D" }}>
                <Trash2 size={13} /> この動画を削除
              </button>
            )
          )}
        </div>
      )}
    </div>
  );
}

function NewReelModal({ clients, initialClientId, ym, users, allReels, onCreate, onSaveDraft, onGoDrafts, onClose }) {
  const [selectedClientId, setSelectedClientId] = useState(initialClientId || "");
  const client = clients.find(c => c.id === selectedClientId);
  const existingReels = allReels.filter(r => r.clientId === selectedClientId);
  const editors = users.filter(u => (u.roles || []).includes("editor"));
  const shooters = users.filter(u => (u.roles || []).includes("shooter"));
  const directors = users.filter(u => (u.roles || []).includes("director"));
  const snsStaff = users.filter(u => (u.roles || []).includes("sns"));
  const cutDraftAssigneeOptions = [...editors, { id: AI_STAFF_ID, name: "AI社員" }];
  const [form, setForm] = useState({
    theme: "", editInstructions: "", script: "", driveUrl: "", referenceVideoUrl: "", assignedStaffId: "", deadline: "", postPlanDate: "", rush: false,
    cutEditorId: "", draftAssigneeId: "", cutDone: false, draftDone: false,
    editorSecondaryId: "", postAssigneeId: "",
    videoFormat: "fixed",
    registeredDate: new Date().toISOString().slice(0, 10),
  });
  const setF = (patch) => setForm(f => ({ ...f, ...patch }));
  const [dupSource, setDupSource] = useState("");
  const [instructionsSubmitted, setInstructionsSubmitted] = useState(false);

  const [recording, setRecording] = useState(false);
  const [voiceTranscript, setVoiceTranscript] = useState("");
  const [voiceLoading, setVoiceLoading] = useState(false);
  const [voiceError, setVoiceError] = useState("");
  const [voiceFilledFields, setVoiceFilledFields] = useState(null);
  const [voiceUnmatchedNames, setVoiceUnmatchedNames] = useState([]);
  const recognitionRef = useRef(null);
  const voiceSupported = typeof window !== "undefined" && (window.SpeechRecognition || window.webkitSpeechRecognition);

  const startRecording = () => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setVoiceError("お使いのブラウザは音声入力に対応していません（Chromeでのご利用を推奨します）。");
      return;
    }
    setVoiceError("");
    setVoiceFilledFields(null);
    setVoiceTranscript("");
    const recognition = new SpeechRecognition();
    recognition.lang = "ja-JP";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      let finalText = "";
      for (let i = 0; i < event.results.length; i++) {
        finalText += event.results[i][0].transcript;
      }
      setVoiceTranscript(finalText);
    };
    recognition.onerror = () => {
      setVoiceError("音声の認識中にエラーが発生しました。もう一度お試しください。");
      setRecording(false);
    };
    recognition.onend = () => {
      setRecording(false);
    };
    recognitionRef.current = recognition;
    recognition.start();
    setRecording(true);
  };

  const stopRecording = () => {
    recognitionRef.current?.stop();
    setRecording(false);
  };

  const applyVoiceInput = async () => {
    if (!voiceTranscript.trim()) return;
    setVoiceLoading(true);
    setVoiceError("");
    setVoiceUnmatchedNames([]);
    try {
      const res = await fetch("/api/voice-fill", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transcript: voiceTranscript }),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || "振り分けに失敗しました");
      const fields = data.fields || {};
      const patch = mapVoiceFieldsToReelPatch(fields, { shooters, editors });
      setForm(f => ({ ...f, ...patch }));
      setVoiceFilledFields(Object.keys(patch));
      // AIが名前を読み取ったのに、登録スタッフと一致しなかったものを検出して知らせる
      const unmatched = [];
      if (fields.shooterName && !patch.assignedStaffId) unmatched.push(`撮影：${fields.shooterName}`);
      if (fields.editorName && !patch.cutEditorId && !patch.draftAssigneeId) unmatched.push(`編集：${fields.editorName}`);
      if (fields.editorAssignments) {
        const roleMap = { cut: "①カット", draft: "②初稿" };
        Object.entries(fields.editorAssignments).forEach(([stage, name]) => {
          const key = stage === "cut" ? "cutEditorId" : stage === "draft" ? "draftAssigneeId" : null;
          if (name && key && !patch[key]) unmatched.push(`${roleMap[stage] || stage}：${name}`);
        });
      }
      setVoiceUnmatchedNames(unmatched);
    } catch (e) {
      setVoiceError("振り分けに失敗しました：" + (e.message || "不明なエラー"));
    } finally {
      setVoiceLoading(false);
    }
  };

  const applyDuplicate = (id) => {
    setDupSource(id);
    if (!id) return;
    const src = existingReels.find(r => r.id === id);
    if (!src) return;
    setForm(prev => ({ ...prev, theme: src.theme, editInstructions: src.editInstructions, script: src.script, driveUrl: "", assignedStaffId: src.assignedStaffId || "", deadline: "", videoFormat: src.videoFormat || "fixed" }));
    setInstructionsSubmitted(false);
  };

  const submit = () => {
    const base = emptyReel(client.id, ym);
    // 撮影は完了済みとして扱う。編集指示は「編集指示をする」を押していれば完了扱いにする。
    // ①②のチェックがこの時点で揃っていれば、編集完了の状態まで進める
    let stage = instructionsSubmitted ? 2 : 1;
    if (stage >= 2 && form.cutDone && form.draftDone) {
      stage = 3;
    }
    // 「登録日」で指定された日付を登録日時として保存する（未指定の場合は本日）
    const { registeredDate, ...formRest } = form;
    const now = new Date();
    const createdAt = registeredDate
      ? new Date(`${registeredDate}T${now.toTimeString().slice(0, 8)}`).toISOString()
      : now.toISOString();
    onCreate({ ...base, ...formRest, createdAt, completedStages: stage });
  };

  // 入力途中の内容をそのまま「下書き」として保存する（テーマ未入力でも保存可。クライアント選択は必須）。
  // 保存した下書きは「動画下書き一覧」ページで後から内容を確認し、本登録できる。
  const saveDraft = () => {
    if (!client) return;
    onSaveDraft({ clientId: client.id, source: "single", ...form });
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(22,23,27,0.55)" }}>
      <div className="w-full max-w-lg rounded-2xl p-5 flex flex-col" style={{ background: "#fff", maxHeight: "90vh" }} onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3 shrink-0">
          <p className="font-bold text-lg" style={{ fontFamily: "'Space Grotesk', sans-serif" }}>新規動画登録</p>
          <button onClick={onClose}><X size={18} /></button>
        </div>

        <div className="overflow-y-auto -mx-1 px-1" style={{ minHeight: 0 }}>
        {!initialClientId && (
          <Field label="クライアント">
            <select value={selectedClientId} onChange={e => { setSelectedClientId(e.target.value); setDupSource(""); setForm(prev => ({ ...prev, theme: "", editInstructions: "", script: "", driveUrl: "", assignedStaffId: "" })); }} className={inputCls} style={inputStyle}>
              <option value="">クライアントを選択してください</option>
              {clients.map(c => <option key={c.id} value={c.id}>{c.companyName}</option>)}
            </select>
          </Field>
        )}
        {client && <p className="text-xs mb-3" style={{ color: "#8B897F" }}>{client.companyName} ・ {monthLabel(ym)}</p>}

        {client && (
          <>
            <div className="rounded-xl p-3 my-2" style={{ background: "#FBE4F1" }}>
              <p className="text-xs font-bold mb-1 flex items-center gap-1.5" style={{ color: "#96185E" }}><Sparkles size={13} /> 音声で入力する</p>
              <p className="text-[11px] mb-2" style={{ color: "#96185E" }}>マイクに向かって話すと、内容をAIが読み取り「テーマ」「編集指示」「台本」に自動で振り分けます（対応ブラウザ：Chrome推奨）。</p>
              <div className="flex items-center gap-2 flex-wrap">
                {!recording ? (
                  <button onClick={startRecording} disabled={!voiceSupported} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 disabled:opacity-50" style={{ background: "#D6248A" }}>
                    🎙️ 録音を開始
                  </button>
                ) : (
                  <button onClick={stopRecording} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 animate-pulse" style={{ background: "#A32D2D" }}>
                    ⏹ 録音を停止（話し終えたら押してください）
                  </button>
                )}
                {voiceTranscript && !recording && (
                  <button onClick={applyVoiceInput} disabled={voiceLoading} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 disabled:opacity-50" style={{ background: "#16171B" }}>
                    {voiceLoading ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />} {voiceLoading ? "振り分け中..." : "内容を各項目に反映"}
                  </button>
                )}
              </div>
              {!voiceSupported && <p className="text-[11px] mt-1" style={{ color: "#A32D2D" }}>お使いのブラウザは音声入力に対応していません。Chromeでのご利用をお試しください。</p>}
              {voiceTranscript && (
                <div className="mt-2 p-2 rounded-lg text-xs" style={{ background: "#fff", color: "#5F5E5A", lineHeight: 1.6 }}>
                  {voiceTranscript}
                </div>
              )}
              {voiceError && <p className="text-xs mt-1" style={{ color: "#A32D2D" }}>{voiceError}</p>}
              {voiceFilledFields && (
                <p className="text-[11px] mt-1" style={{ color: "#96185E" }}>反映しました（{voiceFilledFields.join("・")}）。内容を確認してください。</p>
              )}
              {voiceUnmatchedNames.length > 0 && (
                <p className="text-[11px] mt-1" style={{ color: "#A32D2D" }}>
                  次の名前は登録スタッフと一致せず、反映されませんでした：{voiceUnmatchedNames.join("・")}（プルダウンから手動で選択してください）
                </p>
              )}
            </div>

            {existingReels.length > 0 && (
              <Field label="過去の動画を複製して作成（任意）">
                <select value={dupSource} onChange={e => applyDuplicate(e.target.value)} className={inputCls} style={inputStyle}>
                  <option value="">複製しない（新規に入力）</option>
                  {existingReels.map(r => <option key={r.id} value={r.id}>{monthLabel(r.yearMonth)} ・ {r.theme || "（テーマ未設定）"}</option>)}
                </select>
              </Field>
            )}

            <Field label="登録日">
              <TextInput type="date" value={form.registeredDate || new Date().toISOString().slice(0, 10)} onChange={e => setForm(f => ({ ...f, registeredDate: e.target.value }))} style={{ width: 160 }} />
            </Field>
            <Field label="テーマ"><TextInput value={form.theme} onChange={e => setForm(f => ({ ...f, theme: e.target.value }))} placeholder="今月のリールテーマ" /></Field>
            <Field label="動画タイプ">
              <div className="flex items-center gap-2 flex-wrap">
                {VIDEO_FORMAT_OPTIONS.map(opt => (
                  <label key={opt.key} className="flex items-center gap-1.5 text-xs font-semibold cursor-pointer px-2.5 py-1.5 rounded-lg" style={{ background: form.videoFormat === opt.key ? "#FBE4F1" : "#F4F2EA", color: form.videoFormat === opt.key ? "#D6248A" : "#5F5E5A" }}>
                    <input type="radio" name="newReelVideoFormat" checked={form.videoFormat === opt.key} onChange={() => setForm(f => ({ ...f, videoFormat: opt.key }))} />
                    {opt.label}
                  </label>
                ))}
              </div>
              <p className="text-[10px] mt-1" style={{ color: "#A9A79C" }}>クリエイティブを選んだ場合、尺区分（A／B／C）はディレクターが③チェック完了時に判定して設定します。</p>
            </Field>
            <Field label="編集単価（任意・この案件専用の報酬を直接指定する場合に入力）">
              <div className="grid sm:grid-cols-2 gap-2">
                {EDITOR_STAGES.map(stage => (
                  <div key={stage.key}>
                    <p className="text-[10px] mb-0.5" style={{ color: "#8B897F" }}>{stage.label}</p>
                    <TextInput type="number" value={form[stage.projectRateKey] || ""} onChange={e => setForm(f => ({ ...f, [stage.projectRateKey]: e.target.value }))} placeholder="円" />
                  </div>
                ))}
              </div>
              <p className="text-[10px] mt-1" style={{ color: "#A9A79C" }}>未入力の場合は、経理管理の「報酬単価設定」ページで設定した単価がそのまま適用されます（報酬単価設定ページでも、この案件専用の単価を後から設定・変更できます）。AI社員が担当する工程は報酬が発生しません。</p>
            </Field>
            <Field label="編集指示">
              <TextArea rows={3} value={form.editInstructions} onChange={e => setForm(f => ({ ...f, editInstructions: e.target.value }))} placeholder="テロップの雰囲気、使う素材、尺の目安など" disabled={instructionsSubmitted} />
              {!instructionsSubmitted && existingReels.some(r => r.editInstructions) && (
                <select
                  value=""
                  onChange={e => { if (e.target.value) setForm(f => ({ ...f, editInstructions: e.target.value })); }}
                  className={inputCls}
                  style={{ ...inputStyle, marginTop: 4, fontSize: 11 }}
                >
                  <option value="">過去の編集指示から選んで入力</option>
                  {[...new Set(existingReels.filter(r => r.editInstructions).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).map(r => r.editInstructions))].slice(0, 10).map((text, i) => (
                    <option key={i} value={text}>{text.length > 40 ? text.slice(0, 40) + "…" : text}</option>
                  ))}
                </select>
              )}
              <div className="flex justify-end mt-1">
                {!instructionsSubmitted ? (
                  <button
                    onClick={() => setInstructionsSubmitted(true)}
                    disabled={!form.editInstructions.trim()}
                    className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white disabled:opacity-40"
                    style={{ background: "#16171B" }}
                  >
                    編集指示をする
                  </button>
                ) : (
                  <button onClick={() => setInstructionsSubmitted(false)} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1" style={{ background: "#0E90B8" }}>
                    <CircleCheck size={13} /> 編集指示完了（クリックで編集し直す）
                  </button>
                )}
              </div>
            </Field>
            <Field label="台本（任意）"><TextArea rows={2} value={form.script} onChange={e => setForm(f => ({ ...f, script: e.target.value }))} /></Field>
            <Field label="保存先URL（任意）"><TextInput value={form.driveUrl} onChange={e => setForm(f => ({ ...f, driveUrl: e.target.value }))} placeholder="https://drive.google.com/..." /></Field>
            <Field label="参考動画URL（任意・参考になるショート動画があれば）"><TextInput value={form.referenceVideoUrl} onChange={e => setForm(f => ({ ...f, referenceVideoUrl: e.target.value }))} placeholder="https://www.tiktok.com/... など" /></Field>
            <Field label="担当撮影者（任意）">
              <select value={form.assignedStaffId} onChange={e => setForm(f => ({ ...f, assignedStaffId: e.target.value }))} className={inputCls} style={inputStyle}>
                <option value="">未割り当て</option>
                {users.filter(u => (u.roles || []).includes("shooter")).map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
              </select>
            </Field>
            <Field label="チェック提出期限（任意）"><TextInput type="date" value={form.deadline} onChange={e => setForm(f => ({ ...f, deadline: e.target.value }))} /></Field>
            <Field label="投稿予定日（任意）"><TextInput type="date" value={form.postPlanDate} onChange={e => setForm(f => ({ ...f, postPlanDate: e.target.value }))} /></Field>
            <label className="flex items-center gap-2 text-sm font-semibold px-3 py-2 rounded-lg cursor-pointer mb-2" style={{ background: form.rush ? "#FCEBEB" : "#F4F2EA", color: form.rush ? "#A32D2D" : "#5F5E5A", border: form.rush ? "1px solid #F0A5A5" : "1px solid transparent" }}>
              <input type="checkbox" checked={form.rush} onChange={e => setForm(f => ({ ...f, rush: e.target.checked }))} />
              🔥 即納案件（納期が短い）
            </label>

            <div className="rounded-xl p-3 my-2" style={{ background: "#FAF8F3" }}>
              <p className="text-xs font-bold mb-2 flex items-center gap-1.5"><Scissors size={13} color="#0E90B8" /> 編集進行管理（この時点で担当者・完了チェックも設定できます）</p>
              {[
                { key: "cutEditorId", doneKey: "cutDone", label: "①カット担当", options: cutDraftAssigneeOptions, canToggle: f => !!form[f.key] },
                { key: "draftAssigneeId", doneKey: "draftDone", label: "②初稿担当", options: cutDraftAssigneeOptions, canToggle: f => !!form[f.key] && !!form.cutDone },
              ].map(f => {
                const done = !!form[f.doneKey];
                const canToggle = done || f.canToggle(f);
                return (
                  <div key={f.key} className="rounded-lg p-2 mb-1.5 flex items-center gap-2 flex-wrap" style={{ background: "#fff", border: done ? "1px solid #0E90B8" : "1px solid #EFEDE4" }}>
                    <span className="text-xs font-semibold shrink-0" style={{ width: 96, color: "#5F5E5A" }}>{f.label}</span>
                    <select value={form[f.key] || ""} onChange={e => setF({ [f.key]: e.target.value })} className={inputCls} style={{ ...inputStyle, flex: 1, minWidth: 120 }}>
                      <option value="">未割り当て</option>
                      {f.options.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                    </select>
                    <button
                      type="button"
                      disabled={!canToggle}
                      title={!form[f.key] ? "担当者を割り当ててください" : !done && !canToggle ? "前の工程がまだ完了していません" : ""}
                      onClick={() => canToggle && setF({ [f.doneKey]: !done })}
                      className="text-xs px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 shrink-0 font-semibold disabled:opacity-40"
                      style={{ background: done ? "#0E90B8" : canToggle ? "#D6248A" : "#C4C2B8" }}
                    >
                      {done ? <CircleCheck size={14} /> : <Circle size={14} />} {done ? "完了" : !form[f.key] ? "担当者未割当" : canToggle ? "未完了（クリックで完了）" : "前の工程待ち"}
                    </button>
                  </div>
                );
              })}
              <div className="rounded-lg p-2 mb-1.5 flex items-center gap-2 flex-wrap" style={{ background: "#fff", border: "1px solid #EFEDE4" }}>
                <span className="text-xs font-semibold shrink-0" style={{ width: 96, color: "#5F5E5A" }}>③チェック担当</span>
                <select value={form.editorSecondaryId} onChange={e => setF({ editorSecondaryId: e.target.value })} className={inputCls} style={{ ...inputStyle, flex: 1, minWidth: 120 }}>
                  <option value="">未割り当て</option>
                  {directors.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                </select>
              </div>
              <div className="rounded-lg p-2 flex items-center gap-2 flex-wrap" style={{ background: "#fff", border: "1px solid #EFEDE4" }}>
                <span className="text-xs font-semibold shrink-0" style={{ width: 96, color: "#5F5E5A" }}>④投稿担当</span>
                <select value={form.postAssigneeId} onChange={e => setF({ postAssigneeId: e.target.value })} className={inputCls} style={{ ...inputStyle, flex: 1, minWidth: 120 }}>
                  <option value="">未割り当て</option>
                  {snsStaff.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                </select>
              </div>
            </div>

            <p className="text-[11px]" style={{ color: "#A9A79C" }}>登録すると、この動画は自動的に「編集指示完了」の状態で登録されます。</p>
          </>
        )}
        </div>

        <div className="flex justify-end gap-2 mt-2 pt-2 shrink-0" style={{ borderTop: "1px solid #EFEDE4" }}>
          <button onClick={onClose} className="text-sm font-semibold px-4 py-2 rounded-lg border" style={{ borderColor: "#DEDACD" }}>キャンセル</button>
          {onSaveDraft && (
            <button onClick={saveDraft} disabled={!client} className="text-sm font-semibold px-4 py-2 rounded-lg border disabled:opacity-40" style={{ borderColor: "#DEDACD", color: "#5F5E5A" }} title="入力途中の内容を下書きとして保存し、後から「動画下書き一覧」で本登録できます">下書き保存</button>
          )}
          <ConfirmButton onConfirm={submit} disabled={!client || !form.theme.trim()} className="text-sm font-semibold px-4 py-2 rounded-lg text-white disabled:opacity-40" style={{ background: "#D6248A" }}>登録する</ConfirmButton>
        </div>
      </div>
    </div>
  );
}

// クライアント1社につき、まとめて撮影した複数本（最大12本）の動画を一度に登録するためのページ。
// 通常の新規登録モーダル（NewReelModal）は1本ずつの登録用だが、こちらは「クライアント毎に12本まとめて撮影する」
// という実際の運用に合わせて、クライアントを1つ選んだ上で複数本のテーマ・編集指示などを一覧でまとめて入力できるようにする。
const MAX_BULK_REELS = 12;

// 音声入力ボタン。認識したテキストをそのまま onResult に渡し、呼び出し側でテキスト欄に反映する
// （NewReelModalの「音声で入力する」と違い、AIによる項目振り分けは行わず、話した内容をそのまま文字として反映するシンプルな方式）
function DictationMicButton({ onResult }) {
  const [recording, setRecording] = useState(false);
  const recognitionRef = useRef(null);
  const supported = typeof window !== "undefined" && (window.SpeechRecognition || window.webkitSpeechRecognition);
  if (!supported) return null;
  const toggle = () => {
    if (recording) {
      recognitionRef.current?.stop();
      setRecording(false);
      return;
    }
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    const recognition = new SpeechRecognition();
    recognition.lang = "ja-JP";
    recognition.continuous = true;
    recognition.interimResults = false;
    recognition.onresult = (event) => {
      let text = "";
      for (let i = 0; i < event.results.length; i++) text += event.results[i][0].transcript;
      onResult(text);
    };
    recognition.onerror = () => setRecording(false);
    recognition.onend = () => setRecording(false);
    recognitionRef.current = recognition;
    recognition.start();
    setRecording(true);
  };
  return (
    <button
      type="button"
      onClick={toggle}
      title={recording ? "録音を停止（話し終えたら押してください）" : "音声入力を開始"}
      className={"shrink-0 p-1.5 rounded-lg" + (recording ? " animate-pulse" : "")}
      style={{ background: recording ? "#A32D2D" : "#F4F2EA", color: recording ? "#fff" : "#5F5E5A" }}
    >
      <Mic size={13} />
    </button>
  );
}

function BulkNewReelPage({ clients, reels, setReels, users, onGoReels, onGoReelDetail, onSaveDrafts, onGoDrafts }) {
  const pickableClients = clients.filter(c => (c.contractStatus || "active") !== "cancelled");
  const [clientId, setClientId] = useState("");
  const client = clients.find(c => c.id === clientId);
  const shooters = users.filter(u => (u.roles || []).includes("shooter"));
  const [registeredDate, setRegisteredDate] = useState(toLocalDateStr(new Date()));
  const [commonShooterId, setCommonShooterId] = useState("");
  const [commonDeadline, setCommonDeadline] = useState("");
  const [commonInstructions, setCommonInstructions] = useState("");
  const [commonCutToAI, setCommonCutToAI] = useState(false);
  const [commonDraftToAI, setCommonDraftToAI] = useState(false);
  const [commonVideoFormat, setCommonVideoFormat] = useState("");
  const [autoPostCount, setAutoPostCount] = useState(MAX_BULK_REELS);
  const [autoPostFirstDate, setAutoPostFirstDate] = useState("");
  // チェック提出期限は、投稿予定日のように均等配置するのではなく、月に2回だけ締切日を設けて
  // 前半・後半でまとめて編集してもらう運用のため、本数で区切って2つの期限を設定できるようにする
  const [deadlineSplitCount, setDeadlineSplitCount] = useState(Math.ceil(MAX_BULK_REELS / 2));
  const [deadlineFirst, setDeadlineFirst] = useState("");
  const [deadlineSecond, setDeadlineSecond] = useState("");

  const makeEmptyRow = () => ({ key: uid("row"), theme: "", editInstructions: "", referenceVideoUrl: "", deadline: "", postPlanDate: "", rush: false, cutToAI: false, draftToAI: false, videoFormat: "fixed" });
  const [rows, setRows] = useState(() => Array.from({ length: MAX_BULK_REELS }, makeEmptyRow));
  const [lastRegisteredCount, setLastRegisteredCount] = useState(0);
  const [lastDraftSavedCount, setLastDraftSavedCount] = useState(0);

  // このクライアントの直近の編集指示（新しい順・重複なし・最大10件）を、候補として選べるようにする
  const recentInstructions = useMemo(() => {
    if (!clientId) return [];
    return [...new Set(
      reels.filter(r => r.clientId === clientId && r.editInstructions)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .map(r => r.editInstructions)
    )].slice(0, 10);
  }, [reels, clientId]);
  const InstructionSuggestSelect = ({ onPick }) => (
    recentInstructions.length > 0 && (
      <select value="" onChange={e => { if (e.target.value) onPick(e.target.value); }} className={inputCls} style={{ ...inputStyle, fontSize: 11, padding: "4px 6px", marginTop: 4 }}>
        <option value="">過去の編集指示（直近{recentInstructions.length}件）から選ぶ</option>
        {recentInstructions.map((text, i) => <option key={i} value={text}>{text.length > 40 ? text.slice(0, 40) + "…" : text}</option>)}
      </select>
    )
  );

  const updateRow = (key, patch) => { setLastRegisteredCount(0); setRows(prev => prev.map(r => r.key === key ? { ...r, ...patch } : r)); };
  const addRow = () => setRows(prev => prev.length >= MAX_BULK_REELS ? prev : [...prev, makeEmptyRow()]);
  const removeRow = (key) => setRows(prev => prev.length <= 1 ? prev : prev.filter(r => r.key !== key));
  const resetAll = () => {
    setRows(Array.from({ length: MAX_BULK_REELS }, makeEmptyRow));
    setCommonShooterId(""); setCommonDeadline(""); setCommonInstructions("");
    setCommonCutToAI(false); setCommonDraftToAI(false); setCommonVideoFormat("");
    setAutoPostCount(MAX_BULK_REELS); setAutoPostFirstDate("");
  };

  // 「月の投稿本数」の選択に合わせて、入力欄の行数そのものを増減させる（例：6本を選べば入力欄は6箇所だけ表示）。
  // 行を増やす場合は既存の入力内容をそのまま残し、不足分だけ空の行を追加する。減らす場合は末尾の行を取り除く。
  useEffect(() => {
    const count = Math.max(1, Math.min(MAX_BULK_REELS, autoPostCount));
    setRows(prev => {
      if (prev.length === count) return prev;
      if (prev.length < count) return [...prev, ...Array.from({ length: count - prev.length }, makeEmptyRow)];
      return prev.slice(0, count);
    });
  }, [autoPostCount]);

  // 共通のチェック提出期限・編集指示を、まだ個別入力されていない行だけに反映する
  const applyCommonToEmptyRows = () => {
    setRows(prev => prev.map(r => ({
      ...r,
      deadline: r.deadline || commonDeadline,
      editInstructions: r.editInstructions || commonInstructions,
    })));
  };

  // ①カット・②初稿をチェックしたものだけ、全行まとめてAI社員に設定する（チェックしていない方は変更しない）
  const applyCommonAI = () => {
    if (!commonCutToAI && !commonDraftToAI) return;
    setRows(prev => prev.map(r => ({
      ...r,
      cutToAI: commonCutToAI ? true : r.cutToAI,
      draftToAI: commonDraftToAI ? true : r.draftToAI,
    })));
  };

  // 動画タイプ（定型／クリエイティブ）を全行にまとめて反映する
  const applyCommonVideoFormat = () => {
    if (!commonVideoFormat) return;
    setRows(prev => prev.map(r => ({ ...r, videoFormat: commonVideoFormat })));
  };

  // 「1本目の投稿予定日」と「月の投稿本数」から、1ヶ月の中でバランスよく投稿予定日が並ぶように自動設定する
  // 例：月4本なら、その月の日数（約28〜31日）÷4本＝約7日間隔で、7日・14日・21日・28日のように均等に配置する
  const autoDistributePostDates = () => {
    if (!autoPostFirstDate || !autoPostCount) return;
    const count = Math.max(1, Math.min(MAX_BULK_REELS, autoPostCount));
    const anchor = new Date(`${autoPostFirstDate}T00:00:00`);
    const daysInMonth = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0).getDate();
    const interval = Math.max(1, Math.floor(daysInMonth / count));
    setRows(prev => {
      const base = prev.length < count ? [...prev, ...Array.from({ length: count - prev.length }, makeEmptyRow)] : prev;
      return base.map((r, i) => {
        if (i >= count) return r;
        const d = new Date(anchor);
        d.setDate(d.getDate() + interval * i);
        return { ...r, postPlanDate: toLocalDateStr(d) };
      });
    });
  };

  // チェック提出期限を本数で区切って2つの日付にまとめて設定する（例：1〜6本目はこの日、7〜12本目はこの日）。
  // どちらか一方だけ入力されている場合は、もう一方の対象行のチェック提出期限はそのままにする。
  const applySplitDeadlines = () => {
    if (!deadlineFirst && !deadlineSecond) return;
    const splitAt = Math.max(0, Math.min(rows.length, deadlineSplitCount));
    setRows(prev => prev.map((r, i) => {
      const value = i < splitAt ? deadlineFirst : deadlineSecond;
      return value ? { ...r, deadline: value } : r;
    }));
  };

  const validRows = rows.filter(r => r.theme.trim());

  const submit = () => {
    if (!client || validRows.length === 0) return;
    const ym = (registeredDate || new Date().toISOString().slice(0, 10)).slice(0, 7);
    const now = new Date();
    const baseTime = registeredDate ? new Date(`${registeredDate}T${now.toTimeString().slice(0, 8)}`) : now;
    const newReels = validRows.map((r, i) => {
      // createdAtを1件ごとに1秒ずつずらし、登録した順番がそのまま一覧の並び順になるようにする
      const createdAt = new Date(baseTime.getTime() + i * 1000).toISOString();
      const editInstructions = r.editInstructions || commonInstructions;
      return {
        ...emptyReel(client.id, ym),
        theme: r.theme.trim(),
        editInstructions,
        referenceVideoUrl: r.referenceVideoUrl,
        deadline: r.deadline || commonDeadline,
        postPlanDate: r.postPlanDate,
        rush: r.rush,
        assignedStaffId: commonShooterId,
        cutEditorId: r.cutToAI ? AI_STAFF_ID : "",
        draftAssigneeId: r.draftToAI ? AI_STAFF_ID : "",
        videoFormat: r.videoFormat || "fixed",
        createdAt,
        // 編集指示まで入力済みの動画は「編集指示完了」の状態で、未入力の動画は「撮影完了」の状態で登録する
        completedStages: editInstructions.trim() ? 2 : 1,
      };
    });
    setReels(prev => [...prev, ...newReels]);
    setLastRegisteredCount(newReels.length);
    resetAll();
  };

  // 「本登録する」にはテーマが必須（register()参照）なので、テーマ未入力の行は下書きとして保存しても後で使えない。
  // 以前はテーマ以外に何か入力があれば保存対象にしていたが、チェック提出期限・投稿予定日・編集指示テンプレートの
  // 「共通設定」はテーマが空の行にもまとめて反映されてしまうため、本当は何も入力していない行まで「入力あり」と
  // 判定され、中身のない下書きが大量に保存されてしまう不具合があった。そのため、テーマが入力されている行だけを
  // 「下書き保存」の対象にする。
  const isRowFilled = (r) => !!r.theme.trim();
  const draftableRows = rows.filter(isRowFilled);

  const saveDrafts = () => {
    if (!client || draftableRows.length === 0) return;
    const drafts = draftableRows.map(r => ({
      clientId: client.id,
      source: "bulk",
      theme: r.theme.trim(),
      editInstructions: r.editInstructions || commonInstructions,
      referenceVideoUrl: r.referenceVideoUrl,
      deadline: r.deadline || commonDeadline,
      postPlanDate: r.postPlanDate,
      rush: r.rush,
      assignedStaffId: commonShooterId,
      cutEditorId: r.cutToAI ? AI_STAFF_ID : "",
      draftAssigneeId: r.draftToAI ? AI_STAFF_ID : "",
      videoFormat: r.videoFormat || "fixed",
      registeredDate,
    }));
    onSaveDrafts(drafts);
    setLastDraftSavedCount(drafts.length);
    resetAll();
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
        <h2 style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 20, fontWeight: 700 }}>一括新規動画登録</h2>
      </div>
      <p className="text-xs mb-4" style={{ color: "#8B897F" }}>クライアントを1社選んで、まとめて撮影した複数本の動画を最大{MAX_BULK_REELS}本まで一度に登録できます。テーマが入力されている行だけが登録されます。</p>

      {lastRegisteredCount > 0 && (
        <div className="rounded-xl p-3 mb-4 flex items-center justify-between gap-2 flex-wrap" style={{ background: "#D6F0EA" }}>
          <span className="text-sm font-bold flex items-center gap-1.5" style={{ color: "#0E6B57" }}><CircleCheck size={15} /> {lastRegisteredCount}本の動画を登録しました</span>
          {onGoReels && client && <button onClick={() => onGoReels(client.id)} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white" style={{ background: "#0E6B57" }}>動画制作管理で確認する</button>}
        </div>
      )}
      {lastDraftSavedCount > 0 && (
        <div className="rounded-xl p-3 mb-4 flex items-center justify-between gap-2 flex-wrap" style={{ background: "#FBE4F1" }}>
          <span className="text-sm font-bold flex items-center gap-1.5" style={{ color: "#96185E" }}><CircleCheck size={15} /> {lastDraftSavedCount}本を下書き保存しました</span>
          {onGoDrafts && <button onClick={onGoDrafts} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white" style={{ background: "#96185E" }}>動画下書き一覧で確認する</button>}
        </div>
      )}

      <div className="rounded-2xl p-4 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
        <div className="grid sm:grid-cols-2 gap-3">
          <Field label="クライアント（必須）">
            <select value={clientId} onChange={e => setClientId(e.target.value)} className={inputCls} style={inputStyle}>
              <option value="">クライアントを選択してください</option>
              {pickableClients.map(c => <option key={c.id} value={c.id}>{c.companyName}</option>)}
            </select>
          </Field>
          <Field label="登録日">
            <TextInput type="date" value={registeredDate} onChange={e => setRegisteredDate(e.target.value)} />
          </Field>
        </div>

        <p className="text-xs font-bold mt-2 mb-2" style={{ color: "#5F5E5A" }}>共通設定（複数行にまとめて反映できます）</p>
        <div className="grid sm:grid-cols-3 gap-3">
          <Field label="担当撮影者（任意・全行共通）">
            <select value={commonShooterId} onChange={e => setCommonShooterId(e.target.value)} className={inputCls} style={inputStyle}>
              <option value="">未割り当て</option>
              {shooters.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </Field>
          <Field label="チェック提出期限（任意・未入力行に反映）">
            <TextInput type="date" value={commonDeadline} onChange={e => setCommonDeadline(e.target.value)} />
          </Field>
          <Field label="編集指示テンプレート（任意・未入力行に反映）">
            <div className="flex items-start gap-1.5">
              <TextArea rows={1} value={commonInstructions} onChange={e => setCommonInstructions(e.target.value)} placeholder="全動画共通のテロップの雰囲気など" className="flex-1" />
              <DictationMicButton onResult={text => setCommonInstructions(text)} />
            </div>
            <InstructionSuggestSelect onPick={text => setCommonInstructions(text)} />
          </Field>
        </div>
        <div className="flex items-center justify-between flex-wrap gap-2 mt-2">
          <div className="flex items-center gap-3 flex-wrap">
            <label className="inline-flex items-center gap-1.5 text-xs font-semibold" style={{ color: commonCutToAI ? "#0E6B57" : "#5F5E5A" }}>
              <input type="checkbox" checked={commonCutToAI} onChange={e => setCommonCutToAI(e.target.checked)} /> ①カットをAI社員に（全行）
            </label>
            <label className="inline-flex items-center gap-1.5 text-xs font-semibold" style={{ color: commonDraftToAI ? "#0E6B57" : "#5F5E5A" }}>
              <input type="checkbox" checked={commonDraftToAI} onChange={e => setCommonDraftToAI(e.target.checked)} /> ②初稿をAI社員に（全行）
            </label>
          </div>
          <button type="button" onClick={applyCommonAI} disabled={!commonCutToAI && !commonDraftToAI} className="text-xs font-semibold px-3 py-1.5 rounded-lg border disabled:opacity-40" style={{ borderColor: "#DEDACD" }}>チェックした担当を全行に反映</button>
        </div>
        <div className="flex justify-end mt-1">
          <button type="button" onClick={applyCommonToEmptyRows} className="text-xs font-semibold px-3 py-1.5 rounded-lg border" style={{ borderColor: "#DEDACD" }}>未入力の行に共通設定を反映</button>
        </div>
        <div className="flex items-center justify-between flex-wrap gap-2 mt-2 pt-2" style={{ borderTop: "1px dashed #DEDACD" }}>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs font-semibold" style={{ color: "#5F5E5A" }}>動画タイプ（全行に反映）</span>
            <select value={commonVideoFormat} onChange={e => setCommonVideoFormat(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 160 }}>
              <option value="">選択してください</option>
              {VIDEO_FORMAT_OPTIONS.map(opt => <option key={opt.key} value={opt.key}>{opt.label}</option>)}
            </select>
          </div>
          <button type="button" onClick={applyCommonVideoFormat} disabled={!commonVideoFormat} className="text-xs font-semibold px-3 py-1.5 rounded-lg border disabled:opacity-40" style={{ borderColor: "#DEDACD" }}>全行に反映</button>
        </div>

        <div className="mt-3 pt-3" style={{ borderTop: "1px dashed #DEDACD" }}>
          <p className="text-xs font-bold mb-2" style={{ color: "#5F5E5A" }}>投稿予定日をバランスよく自動設定</p>
          <div className="grid sm:grid-cols-3 gap-3 items-end">
            <Field label="月の投稿本数（入力欄の数もこれに合わせて変わります）">
              <select value={autoPostCount} onChange={e => setAutoPostCount(Number(e.target.value))} className={inputCls} style={inputStyle}>
                {Array.from({ length: MAX_BULK_REELS }, (_, i) => i + 1).map(n => <option key={n} value={n}>{n}本</option>)}
              </select>
            </Field>
            <Field label="1本目の投稿予定日">
              <TextInput type="date" value={autoPostFirstDate} onChange={e => setAutoPostFirstDate(e.target.value)} />
            </Field>
            <button type="button" onClick={autoDistributePostDates} disabled={!autoPostFirstDate} className="text-xs font-semibold px-3 py-2 rounded-lg text-white disabled:opacity-40 h-fit" style={{ background: "#16171B" }}>投稿予定日を自動設定</button>
          </div>
          <p className="text-[10px] mt-1" style={{ color: "#A9A79C" }}>月の投稿本数を選ぶと、下の入力欄もその本数ぶんだけ表示されます（本数を減らすと末尾の行は消えるのでご注意ください）。「投稿予定日を自動設定」を押すと、例えば月4本なら約7日間隔（7日・14日・21日・28日のように）で、1本目から順に投稿予定日欄へ自動入力されます。</p>
        </div>

        <div className="mt-3 pt-3" style={{ borderTop: "1px dashed #DEDACD" }}>
          <p className="text-xs font-bold mb-2" style={{ color: "#5F5E5A" }}>チェック提出期限をまとめて設定（本数で区切って2つの期限を設定）</p>
          <div className="grid sm:grid-cols-3 gap-3 items-end">
            <Field label="①の本数（1本目から何本目まで）">
              <select value={deadlineSplitCount} onChange={e => setDeadlineSplitCount(Number(e.target.value))} className={inputCls} style={inputStyle}>
                {Array.from({ length: MAX_BULK_REELS - 1 }, (_, i) => i + 1).map(n => <option key={n} value={n}>{n}本目まで</option>)}
              </select>
            </Field>
            <Field label={`①の提出期限（1〜${deadlineSplitCount}本目）`}>
              <TextInput type="date" value={deadlineFirst} onChange={e => setDeadlineFirst(e.target.value)} />
            </Field>
            <Field label={`②の提出期限（${deadlineSplitCount + 1}〜${rows.length}本目）`}>
              <TextInput type="date" value={deadlineSecond} onChange={e => setDeadlineSecond(e.target.value)} />
            </Field>
          </div>
          <div className="flex justify-end mt-1">
            <button type="button" onClick={applySplitDeadlines} disabled={!deadlineFirst && !deadlineSecond} className="text-xs font-semibold px-3 py-2 rounded-lg text-white disabled:opacity-40" style={{ background: "#16171B" }}>チェック提出期限をまとめて設定</button>
          </div>
          <p className="text-[10px] mt-1" style={{ color: "#A9A79C" }}>例：1〜6本目はこの日、7〜12本目はこの日、のように月2回の締切でまとめて編集してもらう場合に使います（該当する行のチェック提出期限は上書きされます）。</p>
        </div>
      </div>

      <div className="space-y-2 mb-4">
        {rows.map((r, i) => (
          <div key={r.key} className="rounded-xl p-3" style={{ background: "#fff", border: r.theme.trim() ? "1px solid #D6248A" : "1px solid #EFEDE4" }}>
            <div className="flex items-center gap-2 mb-2">
              <span className="text-xs font-bold shrink-0 rounded-full flex items-center justify-center" style={{ width: 20, height: 20, background: "#F4F2EA", color: "#5F5E5A" }}>{i + 1}</span>
              <TextInput value={r.theme} onChange={e => updateRow(r.key, { theme: e.target.value })} placeholder={`${i + 1}本目のテーマ`} className="flex-1" />
              {rows.length > 1 && (
                <button type="button" onClick={() => removeRow(r.key)} title="この行を削除" className="shrink-0 p-1.5 rounded-lg hover:bg-black/5"><X size={14} color="#8B897F" /></button>
              )}
            </div>
            <div className="grid sm:grid-cols-2 gap-2">
              <div>
                <div className="flex items-start gap-1.5">
                  <TextArea rows={1} value={r.editInstructions} onChange={e => updateRow(r.key, { editInstructions: e.target.value })} placeholder="編集指示（任意・空欄は共通テンプレートを使用）" className="flex-1" />
                  <DictationMicButton onResult={text => updateRow(r.key, { editInstructions: text })} />
                </div>
                <InstructionSuggestSelect onPick={text => updateRow(r.key, { editInstructions: text })} />
              </div>
              <TextInput value={r.referenceVideoUrl} onChange={e => updateRow(r.key, { referenceVideoUrl: e.target.value })} placeholder="参考動画URL（任意）" />
              <div>
                <p className="text-[10px] mb-0.5" style={{ color: "#8B897F" }}>チェック提出期限（任意・空欄は共通設定を使用）</p>
                <TextInput type="date" value={r.deadline} onChange={e => updateRow(r.key, { deadline: e.target.value })} />
              </div>
              <div>
                <p className="text-[10px] mb-0.5" style={{ color: "#8B897F" }}>投稿予定日（任意）</p>
                <TextInput type="date" value={r.postPlanDate} onChange={e => updateRow(r.key, { postPlanDate: e.target.value })} />
              </div>
            </div>
            <div className="flex items-center gap-3 flex-wrap mt-1.5">
              <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: r.rush ? "#A32D2D" : "#A9A79C" }}>
                <input type="checkbox" checked={r.rush} onChange={e => updateRow(r.key, { rush: e.target.checked })} /> 🔥 即納案件
              </label>
              <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: r.cutToAI ? "#0E6B57" : "#A9A79C" }}>
                <input type="checkbox" checked={!!r.cutToAI} onChange={e => updateRow(r.key, { cutToAI: e.target.checked })} /> ①カットをAI社員に任せる
              </label>
              <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: r.draftToAI ? "#0E6B57" : "#A9A79C" }}>
                <input type="checkbox" checked={!!r.draftToAI} onChange={e => updateRow(r.key, { draftToAI: e.target.checked })} /> ②初稿をAI社員に任せる
              </label>
              <div className="inline-flex items-center rounded-lg overflow-hidden border shrink-0" style={{ borderColor: "#DEDACD" }}>
                {VIDEO_FORMAT_OPTIONS.map(opt => (
                  <button key={opt.key} type="button" onClick={() => updateRow(r.key, { videoFormat: opt.key })} className="text-[10px] font-semibold px-2 py-1"
                    style={{ background: (r.videoFormat || "fixed") === opt.key ? "#D6248A" : "#fff", color: (r.videoFormat || "fixed") === opt.key ? "#fff" : "#5F5E5A" }}>
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ))}
      </div>

      <div className="flex items-center justify-between flex-wrap gap-2">
        <button type="button" onClick={addRow} disabled={rows.length >= MAX_BULK_REELS} className="text-sm font-semibold px-3 py-2 rounded-lg border disabled:opacity-40 flex items-center gap-1" style={{ borderColor: "#DEDACD" }}>
          <Plus size={14} /> 行を追加（最大{MAX_BULK_REELS}本・現在{rows.length}行）
        </button>
        <div className="flex items-center gap-2">
          <span className="text-xs" style={{ color: "#8B897F" }}>テーマ入力済み：{validRows.length}本</span>
          {onSaveDrafts && (
            <button type="button" onClick={saveDrafts} disabled={!client || draftableRows.length === 0} className="text-sm font-semibold px-4 py-2 rounded-lg border disabled:opacity-40" style={{ borderColor: "#DEDACD", color: "#5F5E5A" }} title="入力途中の内容を下書きとして保存し、後から「動画下書き一覧」で本登録できます">
              下書き保存（{draftableRows.length}本）
            </button>
          )}
          <ConfirmButton onConfirm={submit} disabled={!client || validRows.length === 0} className="text-sm font-semibold px-4 py-2 rounded-lg text-white disabled:opacity-40" style={{ background: "#D6248A" }}>
            {validRows.length}本をまとめて登録する
          </ConfirmButton>
        </div>
      </div>
    </div>
  );
}

function ReelsPage({ clients, reels, setReels, users, calendarEvents, setCalendarEvents, currentUser, focusClientId, focusReelId, onDirtyChange, onSaveDrafts, onGoDrafts }) {
  const [clientId, setClientId] = useState(focusClientId || "__all__");
  const [ym, setYm] = useState(currentYearMonth());
  const [staffFilter, setStaffFilter] = useState("");
  const [stageFilter, setStageFilter] = useState("");
  const [editorFilter, setEditorFilter] = useState("");
  const [keyword, setKeyword] = useState("");
  const [rushOnly, setRushOnly] = useState(false);
  const [sortOrder, setSortOrder] = useState("");
  const [contractStatusFilter, setContractStatusFilter] = useState("active");
  const [showAllMonths, setShowAllMonths] = useState(!focusClientId);
  const canEdit = true;
  const isAdmin = (currentUser.roles || []).includes("admin");
  const client = clients.find(c => c.id === clientId);
  const allClientsMode = clientId === "__all__";
  const pickableClients = clients.filter(c => !contractStatusFilter || (c.contractStatus || "active") === contractStatusFilter);
  const editorFilterOptions = [...users.filter(u => (u.roles || []).includes("editor")), { id: AI_STAFF_ID, name: "AI社員" }];

  const numberMap = useMemo(() => {
    const sorted = [...reels].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    return new Map(sorted.map((r, i) => [r.id, i + 1]));
  }, [reels]);

  useEffect(() => {
    if (focusClientId) {
      setClientId(focusClientId);
      if (focusReelId) {
        // 特定の動画を開く場合は、月やその他の絞り込みでその動画が隠れてしまわないようにする
        setShowAllMonths(true);
        setStageFilter("");
        setStaffFilter("");
        setContractStatusFilter("");
        setRushOnly(false);
      } else {
        setShowAllMonths(false);
      }
    }
  }, [focusClientId, focusReelId]);

  const [showNew, setShowNew] = useState(false);
  const list = reels
    .filter(r => allClientsMode || r.clientId === clientId)
    .filter(r => {
      if (!contractStatusFilter) return true;
      const c = clients.find(cl => cl.id === r.clientId);
      return c ? (c.contractStatus || "active") === contractStatusFilter : true;
    })
    .filter(r => showAllMonths || r.yearMonth === ym)
    .filter(r => !staffFilter || r.assignedStaffId === staffFilter)
    .filter(r => !stageFilter || STAGE_FILTER_OPTIONS.find(o => o.key === stageFilter)?.test(r))
    .filter(r => !editorFilter || r.cutEditorId === editorFilter || r.draftAssigneeId === editorFilter || r.editorSecondaryId === editorFilter)
    .filter(r => {
      if (!keyword.trim()) return true;
      const kw = keyword.trim().toLowerCase();
      const companyName = (clients.find(cl => cl.id === r.clientId)?.companyName || "");
      return [r.theme, r.editInstructions, r.referenceVideoUrl, companyName].some(v => (v || "").toLowerCase().includes(kw));
    })
    .filter(r => !rushOnly || r.rush)
    .sort((a, b) => {
      // 初稿日順・投稿予定日順は、日付未設定のものを常に末尾に置いた上で、新しい順／古い順を切り替える
      if (sortOrder === "deadlineAsc") return (a.deadline || "9999-99-99").localeCompare(b.deadline || "9999-99-99");
      if (sortOrder === "deadlineDesc") return (b.deadline || "0000-00-00").localeCompare(a.deadline || "0000-00-00");
      if (sortOrder === "postPlanDateAsc") return (a.postPlanDate || "9999-99-99").localeCompare(b.postPlanDate || "9999-99-99");
      if (sortOrder === "postPlanDateDesc") return (b.postPlanDate || "0000-00-00").localeCompare(a.postPlanDate || "0000-00-00");
      if (sortOrder === "registeredDesc") return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
      if (sortOrder === "registeredAsc") return new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
      return b.yearMonth.localeCompare(a.yearMonth);
    });

  const addReel = () => {
    if (!clientId) return;
    setShowNew(true);
  };
  const createReel = (r) => { setReels(prev => [...prev, r]); setShowNew(false); };
  const updateReel = (r) => setReels(prev => prev.map(x => x.id === r.id ? r : x));
  const deleteReel = (id) => {
    setReels(prev => prev.filter(x => x.id !== id));
    // その動画に紐づくカレンダー予定も削除する（複数動画をまとめたイベントは、このIDだけ取り除く）
    setCalendarEvents(prev => prev
      .map(e => (e.reelIds || []).includes(id) ? { ...e, reelIds: e.reelIds.filter(rid => rid !== id) } : e)
      .filter(e => !(e.reelIds && e.reelIds.length === 0))
    );
  };
  const duplicateReelInPlace = (r) => setReels(prev => [...prev, duplicateReel(r, r.clientId, ym)]);

  const shiftMonth = (delta) => {
    const [y, m] = ym.split("-").map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    setYm(d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"));
  };

  const fiscalMonths = useMemo(() => {
    const now = new Date();
    const startYear = now.getMonth() + 1 >= 4 ? now.getFullYear() : now.getFullYear() - 1;
    const months = [];
    for (let i = 0; i < 12; i++) {
      const d = new Date(startYear, 3 + i, 1);
      months.push(d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"));
    }
    return months;
  }, []);

  return (
    <div>
      <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
        <h2 style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 20, fontWeight: 700 }}>動画制作管理</h2>
      </div>

      <div className="flex flex-wrap items-center gap-2 mb-4">
        <select value={contractStatusFilter} onChange={e => setContractStatusFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 150 }}>
          <option value="">契約状況（全て）</option>
          {CONTRACT_STATUS_OPTIONS.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
        </select>
        <select value={clientId} onChange={e => setClientId(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 220 }}>
          <option value="__all__">すべてのクライアントを表示</option>
          {pickableClients.map(c => <option key={c.id} value={c.id}>{c.companyName}</option>)}
        </select>
        <select
          value={showAllMonths ? "__all__" : ym}
          onChange={e => {
            if (e.target.value === "__all__") { setShowAllMonths(true); }
            else { setShowAllMonths(false); setYm(e.target.value); }
          }}
          className={inputCls}
          style={{ ...inputStyle, width: 180 }}
        >
          <option value="__all__">すべての動画（月別）</option>
          {fiscalMonths.map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}
        </select>
        <select value={staffFilter} onChange={e => setStaffFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 180 }}>
          <option value="">担当撮影者（全員）</option>
          {users.filter(u => (u.roles || []).includes("shooter")).map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select>
        <select value={stageFilter} onChange={e => setStageFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 160 }}>
          <option value="">進行状況（絞り込みなし）</option>
          {STAGE_FILTER_OPTIONS.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
        </select>
        <select value={editorFilter} onChange={e => setEditorFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 160 }}>
          <option value="">編集者（全員）</option>
          {editorFilterOptions.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select>
        <TextInput value={keyword} onChange={e => setKeyword(e.target.value)} placeholder="キーワード検索" style={{ width: 180 }} />
        <button onClick={() => setRushOnly(s => !s)} className="text-sm font-semibold px-3 py-2 rounded-lg border flex items-center gap-1" style={{ borderColor: rushOnly ? "#F0A5A5" : "#DEDACD", background: rushOnly ? "#FCEBEB" : "#fff", color: rushOnly ? "#A32D2D" : "#5F5E5A" }}>
          🔥 即納案件のみ
        </button>
        <select value={sortOrder} onChange={e => setSortOrder(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 160 }}>
          <option value="">並び順（通常）</option>
          <option value="deadlineAsc">初稿日順（古い順）</option>
          <option value="deadlineDesc">初稿日順（新しい順）</option>
          <option value="postPlanDateAsc">投稿予定日順（古い順）</option>
          <option value="postPlanDateDesc">投稿予定日順（新しい順）</option>
          <option value="registeredDesc">登録日（新しい順）</option>
          <option value="registeredAsc">登録日（古い順）</option>
        </select>
        {clientId && (
          <button onClick={addReel} className="flex items-center gap-1 text-sm font-semibold px-3 py-2 rounded-lg text-white ml-auto" style={{ background: "#D6248A" }}>
            <Plus size={15} /> 動画を追加
          </button>
        )}
      </div>

      {client && !allClientsMode && !showAllMonths && (
        <p className="text-xs mb-3" style={{ color: "#8B897F" }}>{client.companyName} ・ {monthLabel(ym)} の制作予定 {client.monthlyCount || 0}本 ／ 登録済み {list.length}本</p>
      )}
      {allClientsMode && (
        <p className="text-xs mb-3" style={{ color: "#8B897F" }}>すべてのクライアント{showAllMonths ? "・全期間" : "・" + monthLabel(ym)} ／ 該当 {list.length}本</p>
      )}

      {!clientId && <div className="text-center py-16 rounded-2xl border border-dashed" style={{ borderColor: "#DEDACD", color: "#8B897F" }}>クライアントを選択してください。</div>}
      {clientId && list.length === 0 && <div className="text-center py-16 rounded-2xl border border-dashed" style={{ borderColor: "#DEDACD", color: "#8B897F" }}>該当する動画はまだありません。「動画を追加」から作成できます。</div>}

      <div className="space-y-3">
        {list.map(r => (
          <ReelCard key={r.id} reel={r} client={clients.find(c => c.id === r.clientId)} users={users} calendarEvents={calendarEvents} setCalendarEvents={setCalendarEvents} currentUser={currentUser} onChange={updateReel} onDelete={deleteReel} onDuplicate={duplicateReelInPlace} canEdit={true} showClient={allClientsMode || showAllMonths} pastCaptions={reels.filter(x => x.clientId === r.clientId && x.id !== r.id && x.caption && x.draftDone).map(x => x.caption)} pastInstructions={[...new Set(reels.filter(x => x.clientId === r.clientId && x.id !== r.id && x.editInstructions).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).map(x => x.editInstructions))].slice(0, 10)} pastCaptionInstructions={[...new Set(reels.filter(x => x.clientId === r.clientId && x.id !== r.id && x.captionInstruction).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).map(x => x.captionInstruction))].slice(0, 10)} number={numberMap.get(r.id)} startExpanded={r.id === focusReelId} onDirtyChange={onDirtyChange} />
        ))}
      </div>

      {showNew && (
        <NewReelModal
          clients={clients}
          initialClientId={allClientsMode ? "" : clientId}
          ym={ym}
          users={users}
          allReels={reels}
          onCreate={createReel}
          onSaveDraft={onSaveDrafts ? (d) => onSaveDrafts([d]) : null}
          onGoDrafts={onGoDrafts}
          onClose={() => setShowNew(false)}
        />
      )}
    </div>
  );
}

// 「新規動画登録」「一括新規動画登録」で保存した下書きの一覧ページ。
// 下書きは本登録前の動画案件として reel_drafts テーブルに保存されており、ここで内容を確認・修正したうえで
// 「本登録する」を押すと、正式な動画案件（reels）として動画制作管理に登録される。
function ReelDraftsPage({ clients, users, reelDrafts, setReelDrafts, reels, setReels, currentUser, onGoReels }) {
  const [clientFilter, setClientFilter] = useState("");
  // 解約中のクライアントは現在進行する作業がないため、絞り込みの選択肢には出さない
  const pickableClients = clients.filter(c => (c.contractStatus || "active") !== "cancelled");
  const editors = users.filter(u => (u.roles || []).includes("editor"));
  const shooters = users.filter(u => (u.roles || []).includes("shooter"));
  const directors = users.filter(u => (u.roles || []).includes("director"));
  const snsStaff = users.filter(u => (u.roles || []).includes("sns"));
  const cutDraftAssigneeOptions = [...editors, { id: AI_STAFF_ID, name: "AI社員" }];
  // 一覧性を優先し、編集指示以外の項目は小さいラベル・小さい入力欄で表示する
  const miniInputStyle = { ...inputStyle, fontSize: 11, padding: "4px 6px" };

  // 一括新規動画登録で入力した順（登録順）と同じ並び順になるよう、登録日時の古い方から順に表示する
  // （以前は新しい順に表示しており、一括登録時に入力した順番と一致していなかったため）。
  const list = [...reelDrafts]
    .filter(d => !clientFilter || d.clientId === clientFilter)
    .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));

  // 一括設定（下記パネル）用に、保存した順（登録順）に並べたクライアント絞り込み済みの下書き一覧。
  // 「1本目」「6本目」などの本数指定は、この保存順を基準にする（listと同じ並び順なのでそのまま使う）。
  const clientDraftsAsc = clientFilter ? list : [];

  const update = (id, patch) => setReelDrafts(prev => prev.map(d => d.id === id ? { ...d, ...patch } : d));
  const remove = (id) => setReelDrafts(prev => prev.filter(d => d.id !== id));

  // 以下、一括新規動画登録ページと同じ考え方で、絞り込み中のクライアントの下書きをまとめて修正するための機能。
  // 下書きは後から人間が内容を見返して直すことがあるため、一括登録時と同様の一括設定をここでも使えるようにする。
  const [bulkShooterId, setBulkShooterId] = useState("");
  const [bulkCutToAI, setBulkCutToAI] = useState(false);
  const [bulkDraftToAI, setBulkDraftToAI] = useState(false);
  const [bulkVideoFormat, setBulkVideoFormat] = useState("");
  const [bulkInstructions, setBulkInstructions] = useState("");
  const [bulkAutoPostCount, setBulkAutoPostCount] = useState(1);
  const [bulkAutoPostFirstDate, setBulkAutoPostFirstDate] = useState("");
  const [bulkDeadlineSplitCount, setBulkDeadlineSplitCount] = useState(1);
  const [bulkDeadlineFirst, setBulkDeadlineFirst] = useState("");
  const [bulkDeadlineSecond, setBulkDeadlineSecond] = useState("");

  const applyBulkShooter = () => {
    if (clientDraftsAsc.length === 0) return;
    const ids = new Set(clientDraftsAsc.map(d => d.id));
    setReelDrafts(prev => prev.map(d => ids.has(d.id) ? { ...d, assignedStaffId: bulkShooterId } : d));
  };

  // ①カット・②初稿をチェックしたものだけ、対象の下書き全件にまとめてAI社員を割り当てる（チェックしていない方は変更しない）
  const applyBulkAIAssignees = () => {
    if (clientDraftsAsc.length === 0 || (!bulkCutToAI && !bulkDraftToAI)) return;
    const ids = new Set(clientDraftsAsc.map(d => d.id));
    setReelDrafts(prev => prev.map(d => {
      if (!ids.has(d.id)) return d;
      return {
        ...d,
        cutEditorId: bulkCutToAI ? AI_STAFF_ID : d.cutEditorId,
        draftAssigneeId: bulkDraftToAI ? AI_STAFF_ID : d.draftAssigneeId,
      };
    }));
  };

  const applyBulkInstructions = () => {
    if (clientDraftsAsc.length === 0 || !bulkInstructions.trim()) return;
    const ids = new Set(clientDraftsAsc.map(d => d.id));
    setReelDrafts(prev => prev.map(d => (ids.has(d.id) && !(d.editInstructions || "").trim()) ? { ...d, editInstructions: bulkInstructions } : d));
  };

  // 動画タイプ（定型／クリエイティブ／ショートドラマ）を、絞り込み中の下書き全件にまとめて反映する
  const applyBulkVideoFormat = () => {
    if (clientDraftsAsc.length === 0 || !bulkVideoFormat) return;
    const ids = new Set(clientDraftsAsc.map(d => d.id));
    setReelDrafts(prev => prev.map(d => ids.has(d.id) ? { ...d, videoFormat: bulkVideoFormat } : d));
  };

  const applyBulkAutoPostDates = () => {
    if (clientDraftsAsc.length === 0 || !bulkAutoPostFirstDate) return;
    const count = Math.max(1, Math.min(clientDraftsAsc.length, bulkAutoPostCount));
    const anchor = new Date(`${bulkAutoPostFirstDate}T00:00:00`);
    const daysInMonth = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0).getDate();
    const interval = Math.max(1, Math.floor(daysInMonth / count));
    const patches = new Map();
    clientDraftsAsc.slice(0, count).forEach((d, i) => {
      const dt = new Date(anchor);
      dt.setDate(dt.getDate() + interval * i);
      patches.set(d.id, toLocalDateStr(dt));
    });
    setReelDrafts(prev => prev.map(d => patches.has(d.id) ? { ...d, postPlanDate: patches.get(d.id) } : d));
  };

  // チェック提出期限を本数で区切って2つの日付にまとめて設定する（例：1〜6本目はこの日、7〜12本目はこの日）
  const applyBulkSplitDeadlines = () => {
    if (clientDraftsAsc.length === 0 || (!bulkDeadlineFirst && !bulkDeadlineSecond)) return;
    const splitAt = Math.max(0, Math.min(clientDraftsAsc.length, bulkDeadlineSplitCount));
    const patches = new Map();
    clientDraftsAsc.forEach((d, i) => {
      const value = i < splitAt ? bulkDeadlineFirst : bulkDeadlineSecond;
      if (value) patches.set(d.id, value);
    });
    setReelDrafts(prev => prev.map(d => patches.has(d.id) ? { ...d, deadline: patches.get(d.id) } : d));
  };

  // 下書きの内容をもとに正式な動画案件を作成し、動画制作管理に登録する。登録後はこの下書きを一覧から削除する。
  const register = (draft) => {
    const client = clients.find(c => c.id === draft.clientId);
    if (!client || !(draft.theme || "").trim()) return;
    const registeredDate = draft.registeredDate || toLocalDateStr(new Date());
    const ym = registeredDate.slice(0, 7);
    const now = new Date();
    const createdAt = new Date(`${registeredDate}T${now.toTimeString().slice(0, 8)}`).toISOString();
    let stage = (draft.editInstructions || "").trim() ? 2 : 1;
    if (stage >= 2 && draft.cutDone && draft.draftDone) stage = 3;
    const rest = { ...draft };
    delete rest.id; delete rest.createdAt; delete rest.createdBy; delete rest.source; delete rest.registeredDate; delete rest.clientId;
    const newReel = { ...emptyReel(client.id, ym), ...rest, createdAt, completedStages: stage };
    setReels(prev => [...prev, newReel]);
    remove(draft.id);
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
        <h2 style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 20, fontWeight: 700 }}>動画下書き一覧</h2>
      </div>
      <p className="text-xs mb-4" style={{ color: "#8B897F" }}>「新規動画登録」「一括新規動画登録」で下書き保存した動画の一覧です。内容を確認・修正してから「本登録する」を押すと、動画制作管理に正式に登録されます（テーマの入力が必要です）。</p>

      <div className="flex flex-wrap items-center gap-2 mb-4">
        <select value={clientFilter} onChange={e => setClientFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 220 }}>
          <option value="">すべてのクライアント</option>
          {pickableClients.map(c => <option key={c.id} value={c.id}>{c.companyName}</option>)}
        </select>
        <span className="text-xs" style={{ color: "#8B897F" }}>下書き {list.length}件</span>
      </div>

      {clientFilter && clientDraftsAsc.length > 0 && (
        <div className="rounded-2xl p-4 mb-4" style={{ background: "#FAF8F3", border: "1px solid #DEDACD" }}>
          <p className="text-xs font-bold mb-2" style={{ color: "#5F5E5A" }}>選択中のクライアントの下書きをまとめて設定（一括新規動画登録と同じ操作です・保存した順を1本目として数えます・{clientDraftsAsc.length}件が対象）</p>

          <div className="grid sm:grid-cols-3 gap-3 items-end mb-2">
            <Field label="担当撮影者（全件に反映）">
              <select value={bulkShooterId} onChange={e => setBulkShooterId(e.target.value)} className={inputCls} style={inputStyle}>
                <option value="">未割り当て</option>
                {shooters.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
              </select>
            </Field>
            <button type="button" onClick={applyBulkShooter} className="text-xs font-semibold px-3 py-2 rounded-lg text-white h-fit" style={{ background: "#16171B" }}>担当撮影者を全件に反映</button>
          </div>

          <div className="grid sm:grid-cols-3 gap-3 items-end mb-2">
            <Field label="動画タイプ（全件に反映）">
              <select value={bulkVideoFormat} onChange={e => setBulkVideoFormat(e.target.value)} className={inputCls} style={inputStyle}>
                <option value="">選択してください</option>
                {VIDEO_FORMAT_OPTIONS.map(opt => <option key={opt.key} value={opt.key}>{opt.label}</option>)}
              </select>
            </Field>
            <button type="button" onClick={applyBulkVideoFormat} disabled={!bulkVideoFormat} className="text-xs font-semibold px-3 py-2 rounded-lg text-white disabled:opacity-40 h-fit" style={{ background: "#16171B" }}>動画タイプを全件に反映</button>
          </div>

          <div className="flex items-center justify-between flex-wrap gap-2 mb-2">
            <div className="flex items-center gap-3 flex-wrap">
              <label className="inline-flex items-center gap-1.5 text-xs font-semibold" style={{ color: bulkCutToAI ? "#0E6B57" : "#5F5E5A" }}>
                <input type="checkbox" checked={bulkCutToAI} onChange={e => setBulkCutToAI(e.target.checked)} /> ①カットをAI社員に
              </label>
              <label className="inline-flex items-center gap-1.5 text-xs font-semibold" style={{ color: bulkDraftToAI ? "#0E6B57" : "#5F5E5A" }}>
                <input type="checkbox" checked={bulkDraftToAI} onChange={e => setBulkDraftToAI(e.target.checked)} /> ②初稿をAI社員に
              </label>
            </div>
            <button type="button" onClick={applyBulkAIAssignees} disabled={!bulkCutToAI && !bulkDraftToAI} className="text-xs font-semibold px-3 py-2 rounded-lg text-white disabled:opacity-40 h-fit" style={{ background: "#16171B" }}>チェックした担当を全件に反映</button>
          </div>

          <div className="grid sm:grid-cols-3 gap-3 items-end mb-2">
            <Field label="編集指示テンプレート（未入力の下書きのみ反映）">
              <TextArea rows={1} value={bulkInstructions} onChange={e => setBulkInstructions(e.target.value)} placeholder="全動画共通のテロップの雰囲気など" />
            </Field>
            <button type="button" onClick={applyBulkInstructions} disabled={!bulkInstructions.trim()} className="text-xs font-semibold px-3 py-2 rounded-lg text-white disabled:opacity-40 h-fit" style={{ background: "#16171B" }}>未入力の下書きに反映</button>
          </div>

          <div className="pt-2" style={{ borderTop: "1px dashed #DEDACD" }}>
            <p className="text-xs font-bold mb-2" style={{ color: "#5F5E5A" }}>投稿予定日をバランスよく自動設定</p>
            <div className="grid sm:grid-cols-3 gap-3 items-end">
              <Field label="本数">
                <select value={bulkAutoPostCount} onChange={e => setBulkAutoPostCount(Number(e.target.value))} className={inputCls} style={inputStyle}>
                  {Array.from({ length: clientDraftsAsc.length }, (_, i) => i + 1).map(n => <option key={n} value={n}>{n}本</option>)}
                </select>
              </Field>
              <Field label="1本目の投稿予定日">
                <TextInput type="date" value={bulkAutoPostFirstDate} onChange={e => setBulkAutoPostFirstDate(e.target.value)} />
              </Field>
              <button type="button" onClick={applyBulkAutoPostDates} disabled={!bulkAutoPostFirstDate} className="text-xs font-semibold px-3 py-2 rounded-lg text-white disabled:opacity-40 h-fit" style={{ background: "#16171B" }}>投稿予定日を自動設定</button>
            </div>
          </div>

          <div className="pt-2 mt-2" style={{ borderTop: "1px dashed #DEDACD" }}>
            <p className="text-xs font-bold mb-2" style={{ color: "#5F5E5A" }}>チェック提出期限をまとめて設定（本数で区切って2つの期限を設定）</p>
            <div className="grid sm:grid-cols-3 gap-3 items-end">
              <Field label="①の本数（1本目から何本目まで）">
                <select value={bulkDeadlineSplitCount} onChange={e => setBulkDeadlineSplitCount(Number(e.target.value))} className={inputCls} style={inputStyle}>
                  {Array.from({ length: Math.max(1, clientDraftsAsc.length - 1) }, (_, i) => i + 1).map(n => <option key={n} value={n}>{n}本目まで</option>)}
                </select>
              </Field>
              <Field label={`①の提出期限（1〜${bulkDeadlineSplitCount}本目）`}>
                <TextInput type="date" value={bulkDeadlineFirst} onChange={e => setBulkDeadlineFirst(e.target.value)} />
              </Field>
              <Field label={`②の提出期限（${bulkDeadlineSplitCount + 1}〜${clientDraftsAsc.length}本目）`}>
                <TextInput type="date" value={bulkDeadlineSecond} onChange={e => setBulkDeadlineSecond(e.target.value)} />
              </Field>
            </div>
            <div className="flex justify-end mt-1">
              <button type="button" onClick={applyBulkSplitDeadlines} disabled={!bulkDeadlineFirst && !bulkDeadlineSecond} className="text-xs font-semibold px-3 py-2 rounded-lg text-white disabled:opacity-40" style={{ background: "#16171B" }}>チェック提出期限をまとめて設定</button>
            </div>
          </div>
        </div>
      )}

      {list.length === 0 && <p className="text-sm" style={{ color: "#8B897F" }}>下書きはありません。</p>}

      <div className="flex flex-col gap-3">
        {list.map(d => {
          const draftClient = clients.find(c => c.id === d.clientId);
          const creator = users.find(u => u.id === d.createdBy);
          return (
            <div key={d.id} className="rounded-xl p-2" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
              <div className="flex items-start justify-between gap-2 mb-1 flex-wrap">
                <div className="min-w-0">
                  <span className="text-[11px] font-semibold" style={{ color: "#D6248A" }}>{draftClient?.companyName || "クライアント不明"}</span>
                  <span className="text-[9px] ml-1.5" style={{ color: "#A9A79C" }}>
                    {d.createdAt ? new Date(d.createdAt).toLocaleString("ja-JP") : ""}{creator ? ` ・ ${creator.name}が保存` : ""}{d.source === "bulk" ? "（一括）" : d.source === "single" ? "（新規登録）" : ""}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <ConfirmButton onConfirm={() => remove(d.id)} className="text-[10px] font-semibold px-2 py-1 rounded-lg border" style={{ borderColor: "#F0A5A5", color: "#A32D2D" }}>削除</ConfirmButton>
                  <ConfirmButton onConfirm={() => register(d)} disabled={!draftClient || !(d.theme || "").trim()} className="text-[10px] font-semibold px-2 py-1 rounded-lg text-white disabled:opacity-40" style={{ background: "#0E6B57" }}>本登録する</ConfirmButton>
                </div>
              </div>

              <div className="grid sm:grid-cols-12 gap-1.5 items-start">
                <div className="sm:col-span-4">
                  <MiniField label="テーマ"><TextInput value={d.theme || ""} onChange={e => update(d.id, { theme: e.target.value })} placeholder="テーマ" style={miniInputStyle} /></MiniField>
                </div>
                <div className="sm:col-span-8">
                  <MiniField label="編集指示"><TextArea rows={2} value={d.editInstructions || ""} onChange={e => update(d.id, { editInstructions: e.target.value })} /></MiniField>
                </div>
              </div>
              <div className="grid sm:grid-cols-6 gap-1.5 mt-1.5">
                <MiniField label="参考動画URL"><TextInput value={d.referenceVideoUrl || ""} onChange={e => update(d.id, { referenceVideoUrl: e.target.value })} style={miniInputStyle} /></MiniField>
                <MiniField label="担当撮影者">
                  <select value={d.assignedStaffId || ""} onChange={e => update(d.id, { assignedStaffId: e.target.value })} className={inputCls} style={miniInputStyle}>
                    <option value="">未割り当て</option>
                    {shooters.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                </MiniField>
                <MiniField label="チェック提出期限"><TextInput type="date" value={d.deadline || ""} onChange={e => update(d.id, { deadline: e.target.value })} style={miniInputStyle} /></MiniField>
                <MiniField label="投稿予定日"><TextInput type="date" value={d.postPlanDate || ""} onChange={e => update(d.id, { postPlanDate: e.target.value })} style={miniInputStyle} /></MiniField>
                <MiniField label="登録日"><TextInput type="date" value={d.registeredDate || ""} onChange={e => update(d.id, { registeredDate: e.target.value })} style={miniInputStyle} /></MiniField>
                <MiniField label="動画タイプ">
                  <select value={d.videoFormat || "fixed"} onChange={e => update(d.id, { videoFormat: e.target.value })} className={inputCls} style={miniInputStyle}>
                    {VIDEO_FORMAT_OPTIONS.map(opt => <option key={opt.key} value={opt.key}>{opt.label}</option>)}
                  </select>
                </MiniField>
                <label className="flex items-center justify-center gap-1 text-[10px] font-semibold px-1.5 py-1 rounded-lg cursor-pointer self-end" style={{ background: d.rush ? "#FCEBEB" : "#F4F2EA", color: d.rush ? "#A32D2D" : "#5F5E5A", border: d.rush ? "1px solid #F0A5A5" : "1px solid transparent" }}>
                  <input type="checkbox" checked={!!d.rush} onChange={e => update(d.id, { rush: e.target.checked })} />
                  🔥 即納
                </label>
                <MiniField label="①カット担当">
                  <select value={d.cutEditorId || ""} onChange={e => update(d.id, { cutEditorId: e.target.value })} className={inputCls} style={miniInputStyle}>
                    <option value="">未割り当て</option>
                    {cutDraftAssigneeOptions.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                </MiniField>
                <MiniField label="②初稿担当">
                  <select value={d.draftAssigneeId || ""} onChange={e => update(d.id, { draftAssigneeId: e.target.value })} className={inputCls} style={miniInputStyle}>
                    <option value="">未割り当て</option>
                    {cutDraftAssigneeOptions.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                </MiniField>
                <MiniField label="③チェック担当">
                  <select value={d.editorSecondaryId || ""} onChange={e => update(d.id, { editorSecondaryId: e.target.value })} className={inputCls} style={miniInputStyle}>
                    <option value="">未割り当て</option>
                    {directors.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                </MiniField>
                <MiniField label="④投稿担当">
                  <select value={d.postAssigneeId || ""} onChange={e => update(d.id, { postAssigneeId: e.target.value })} className={inputCls} style={miniInputStyle}>
                    <option value="">未割り当て</option>
                    {snsStaff.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                </MiniField>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// スタッフごとに固定の色を割り当てる（カレンダーで誰がいつ稼働しているか一目で分かるように）
const STAFF_COLORS = ["#D6248A", "#0E90B8", "#F6934B", "#6B3FA0", "#2E9E5B", "#C0392B", "#1F6FEB", "#B8860B", "#008B8B", "#8E44AD"];
function staffColor(staffId) {
  if (!staffId) return "#8B897F";
  let hash = 0;
  for (let i = 0; i < staffId.length; i++) hash = (hash * 31 + staffId.charCodeAt(i)) >>> 0;
  return STAFF_COLORS[hash % STAFF_COLORS.length];
}

const EVENT_TYPES = [
  { key: "shoot", label: "撮影", color: "#D6248A" },
  { key: "edit", label: "編集稼働", color: "#0E90B8" },
];
const EDIT_TASK_OPTIONS = [
  { key: "all", label: "編集（工程指定なし）" },
  { key: "cut", label: "①カット" },
  { key: "draft", label: "②初稿" },
  { key: "check", label: "③チェック" },
];

function emptyCalendarEvent() {
  return { id: uid("event"), staffId: "", staffIds: [], reelIds: [], type: "shoot", editTask: "all", startDate: "", endDate: "", startTime: "", endTime: "", note: "", createdAt: new Date().toISOString() };
}

function CalendarWidget({ events, setEvents, users, reels, setReels, clients, onGoReels, onGoTaskSection }) {
  const [month, setMonth] = useState(currentYearMonth());
  const [form, setForm] = useState(emptyCalendarEvent());
  const [showForm, setShowForm] = useState(false);
  const [selectedStaffId, setSelectedStaffId] = useState(null);
  const [selectedDate, setSelectedDate] = useState(null);
  const [editingEventId, setEditingEventId] = useState(null);
  const [editForm, setEditForm] = useState(null);
  const [confirmDeleteEventId, setConfirmDeleteEventId] = useState(null);

  const postDeadlineColor = (r) => postDeadlineStage(r).color;
  const postDeadlineStageLabel = (r) => postDeadlineStage(r).label;
  const goToReelStage = (r) => {
    if (r.clientConfirmed) {
      onGoTaskSection && onGoTaskSection("post");
      return;
    }
    if (r.checkSubmitted) {
      onGoTaskSection && onGoTaskSection("clientcheck");
      return;
    }
    const targetId = (r.cutEditorId || r.draftAssigneeId || r.editorSecondaryId) ? "dashboard-inprogress" : "dashboard-pickup";
    const el = document.getElementById(targetId);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const [y, m] = month.split("-").map(Number);
  const firstDay = new Date(y, m - 1, 1);
  const daysInMonth = new Date(y, m, 0).getDate();
  const startWeekday = firstDay.getDay();

  const shiftMonth = (delta) => {
    const d = new Date(y, m - 1 + delta, 1);
    setMonth(d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"));
  };

  const dateStr = (day) => `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const eventsOnDay = (day) => {
    const ds = dateStr(day);
    return events.filter(e => e.startDate && e.endDate && e.startDate <= ds && e.endDate >= ds);
  };

  const editableReels = reels.filter(r => r.completedStages < 5);
  const toggleReelId = (list, id) => list.includes(id) ? list.filter(x => x !== id) : [...list, id];

  const applyDatesToReels = (reelIds, startDate, endDate) => {
    if (!reelIds || reelIds.length === 0 || !setReels) return;
    setReels(prev => prev.map(r => reelIds.includes(r.id) ? { ...r, editStartDate: startDate, editEndDate: endDate } : r));
  };
  const clearDatesFromReels = (reelIds) => {
    if (!reelIds || reelIds.length === 0 || !setReels) return;
    setReels(prev => prev.map(r => reelIds.includes(r.id) ? { ...r, editStartDate: "", editEndDate: "" } : r));
  };

  const addEvent = () => {
    const staffIds = form.staffIds || [];
    if (staffIds.length === 0 || !form.startDate) return;
    const endDate = (form.type === "edit" ? form.endDate : "") || form.startDate;
    const { staffIds: _omit, ...base } = form;
    const newEvents = staffIds.map(sid => ({ ...base, staffId: sid, id: uid("event"), endDate }));
    setEvents(prev => [...prev, ...newEvents]);
    if (form.type === "edit" && form.reelIds.length > 0) {
      applyDatesToReels(form.reelIds, form.startDate, endDate);
    }
    setForm(emptyCalendarEvent());
    setShowForm(false);
  };
  const removeEvent = (id) => {
    const ev = events.find(e => e.id === id);
    setEvents(prev => prev.filter(e => e.id !== id));
    if (ev?.type === "edit" && ev.reelIds?.length) {
      clearDatesFromReels(ev.reelIds);
    }
  };

  const startEditEvent = (ev) => {
    setEditingEventId(ev.id);
    setEditForm({ ...ev, reelIds: ev.reelIds || [] });
  };
  const cancelEditEvent = () => { setEditingEventId(null); setEditForm(null); };
  const saveEditEvent = () => {
    if (!editForm.staffId || !editForm.startDate) return;
    const endDate = (editForm.type === "edit" ? editForm.endDate : "") || editForm.startDate;
    const prevEvent = events.find(e => e.id === editForm.id);
    // 対象動画から外れたものの日付をクリア
    const removedReelIds = (prevEvent?.reelIds || []).filter(id => !editForm.reelIds.includes(id));
    if (removedReelIds.length) clearDatesFromReels(removedReelIds);
    setEvents(prev => prev.map(e => e.id === editForm.id ? { ...editForm, endDate } : e));
    if (editForm.type === "edit" && editForm.reelIds.length > 0) {
      applyDatesToReels(editForm.reelIds, editForm.startDate, endDate);
    }
    setEditingEventId(null);
    setEditForm(null);
  };

  const cells = [];
  for (let i = 0; i < startWeekday; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);
  const todayStr = new Date().toISOString().slice(0, 10);

  const selectedStaff = selectedStaffId ? users.find(u => u.id === selectedStaffId) : null;
  const staffSchedule = selectedStaffId
    ? events.filter(e => e.staffId === selectedStaffId).sort((a, b) => (a.startDate || "").localeCompare(b.startDate || ""))
    : [];

  const reelLabel = (r) => {
    const c = clients.find(x => x.id === r.clientId);
    return `${c?.companyName || ""} ・ ${r.theme || "テーマ未設定"}`;
  };

  return (
    <div className="rounded-2xl p-5 mb-6" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
      <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
        <p className="font-bold flex items-center gap-1.5" style={{ fontFamily: "'Space Grotesk', sans-serif" }}><Calendar size={16} color="#D6248A" /> 月間カレンダー（撮影日・編集稼働期間）</p>
        <div className="flex items-center gap-2 flex-wrap">
          <select value={selectedStaffId || ""} onChange={e => setSelectedStaffId(e.target.value || null)} className={inputCls} style={{ ...inputStyle, width: 200 }}>
            <option value="">スタッフの予定を確認・編集</option>
            {users.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
          <button onClick={() => setShowForm(s => !s)} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1" style={{ background: "#D6248A" }}><Plus size={13} />予定を登録</button>
        </div>
      </div>
      <p className="text-[11px] mb-2 flex items-center gap-1" style={{ color: "#8B897F" }}>
        <span className="rounded-full inline-block" style={{ width: 6, height: 6, background: "#6B3FA0" }} /> は、その曜日を投稿日にしているクライアントがいることを示します（マスの下部）
      </p>
      <div className="flex items-center gap-2 flex-wrap mb-3">
        {users.map(u => (
          <span key={u.id} className="text-[10px] px-1.5 py-0.5 rounded-full flex items-center gap-1" style={{ background: "#FAF8F3", color: "#5F5E5A" }}>
            <span className="rounded-full inline-block" style={{ width: 8, height: 8, background: staffColor(u.id) }} /> {u.name}
          </span>
        ))}
      </div>

      {showForm && (
        <div className="rounded-xl p-3 mb-3" style={{ background: "#FAF8F3" }}>
          <div className="flex items-center gap-2 mb-2">
            <VoiceScheduleButton
              full
              label="音声で入力する"
              onResult={(fields) => {
                setForm(f => {
                  const next = { ...f };
                  if (fields.type === "shoot" || fields.type === "edit") next.type = fields.type;
                  if (fields.editTask && EDIT_TASK_OPTIONS.some(t => t.key === fields.editTask)) next.editTask = fields.editTask;
                  if (fields.startDate) next.startDate = fields.startDate;
                  if (fields.endDate) next.endDate = fields.endDate;
                  if (fields.startTime) next.startTime = fields.startTime;
                  if (fields.endTime) next.endTime = fields.endTime;
                  if (fields.note) next.note = fields.note;
                  if (fields.staffName) {
                    const pool = next.type === "shoot" ? users.filter(u => (u.roles || []).includes("shooter")) : users.filter(u => (u.roles || []).includes("editor"));
                    const matched = findUserByName(fields.staffName, pool, fields.staffNameReading);
                    if (matched) next.staffIds = [...new Set([...(next.staffIds || []), matched.id])];
                  }
                  return next;
                });
              }}
            />
            <p className="text-[11px]" style={{ color: "#8B897F" }}>種別・担当者・日時・工程などをまとめて話すと自動入力されます。内容を確認してから「登録する」を押してください。</p>
          </div>
          <div className="grid md:grid-cols-6 gap-2 items-end">
          <Field label="種別">
            <select value={form.type} onChange={e => setForm(f => ({ ...f, type: e.target.value, reelIds: [] }))} className={inputCls} style={inputStyle}>
              {EVENT_TYPES.map(t => <option key={t.key} value={t.key}>{t.label}</option>)}
            </select>
          </Field>
          <Field label="担当者（複数選択可）">
            <div className="max-h-28 overflow-y-auto rounded-lg border p-1.5 space-y-1" style={{ borderColor: "#DEDACD", background: "#fff" }}>
              {users.filter(u => form.type === "shoot" ? (u.roles || []).includes("shooter") : (u.roles || []).includes("editor")).map(u => (
                <label key={u.id} className="flex items-center gap-1.5 text-[11px] cursor-pointer">
                  <input type="checkbox" checked={(form.staffIds || []).includes(u.id)} onChange={() => setForm(f => ({ ...f, staffIds: toggleReelId(f.staffIds || [], u.id) }))} />
                  <span className="truncate">{u.name}</span>
                </label>
              ))}
            </div>
          </Field>
          {form.type === "edit" && (
            <Field label="対象工程">
              <select value={form.editTask || "all"} onChange={e => setForm(f => ({ ...f, editTask: e.target.value }))} className={inputCls} style={inputStyle}>
                {EDIT_TASK_OPTIONS.map(t => <option key={t.key} value={t.key}>{t.label}</option>)}
              </select>
            </Field>
          )}
          {form.type === "edit" && (
            <Field label="対象動画（複数選択可・任意）">
              <div className="max-h-28 overflow-y-auto rounded-lg border p-1.5 space-y-1" style={{ borderColor: "#DEDACD", background: "#fff" }}>
                {editableReels.length === 0 && <p className="text-[11px]" style={{ color: "#A9A79C" }}>対象動画がありません</p>}
                {editableReels.map(r => (
                  <label key={r.id} className="flex items-center gap-1.5 text-[11px] cursor-pointer">
                    <input type="checkbox" checked={form.reelIds.includes(r.id)} onChange={() => setForm(f => ({ ...f, reelIds: toggleReelId(f.reelIds, r.id) }))} />
                    <span className="truncate">{reelLabel(r)}</span>
                  </label>
                ))}
              </div>
            </Field>
          )}
          <Field label={form.type === "shoot" ? "撮影日" : "開始日"}>
            <TextInput type="date" value={form.startDate} onChange={e => setForm(f => ({ ...f, startDate: e.target.value }))} />
          </Field>
          {form.type === "edit" && (
            <Field label="終了日">
              <TextInput type="date" value={form.endDate} onChange={e => setForm(f => ({ ...f, endDate: e.target.value }))} />
            </Field>
          )}
          <Field label="開始時刻（任意）">
            <TextInput type="time" step={600} value={form.startTime || ""} onChange={e => setForm(f => ({ ...f, startTime: e.target.value }))} />
          </Field>
          <Field label="終了時刻（任意）">
            <TextInput type="time" step={600} value={form.endTime || ""} onChange={e => setForm(f => ({ ...f, endTime: e.target.value }))} />
          </Field>
          <Field label="メモ（任意）">
            <TextInput value={form.note} onChange={e => setForm(f => ({ ...f, note: e.target.value }))} placeholder="クライアント名など" />
          </Field>
          <ConfirmButton onConfirm={addEvent} disabled={!(form.staffIds || []).length || !form.startDate} className="text-xs font-semibold px-3 py-2 rounded-lg text-white disabled:opacity-40 h-fit" style={{ background: "#16171B" }}>登録する</ConfirmButton>
          </div>
        </div>
      )}

      {selectedDate && (
        <div className="rounded-xl p-3 mb-3" style={{ background: "#F3EEFB" }}>
          <div className="flex items-center justify-between mb-2">
            <p className="text-xs font-bold" style={{ color: "#6B3FA0" }}>{selectedDate} の予定一覧</p>
            <button onClick={() => setSelectedDate(null)} className="text-xs" style={{ color: "#6B3FA0" }}><X size={14} /></button>
          </div>
          {(() => {
            const dayList = events.filter(e => e.startDate && e.endDate && e.startDate <= selectedDate && e.endDate >= selectedDate)
              .sort((a, b) => (a.startTime || "").localeCompare(b.startTime || ""));
            if (dayList.length === 0) return <p className="text-xs" style={{ color: "#8B897F" }}>この日の予定はありません。</p>;
            return (
              <div className="space-y-1.5">
                {dayList.map(ev => {
                  const staff = users.find(u => u.id === ev.staffId);
                  const type = EVENT_TYPES.find(t => t.key === ev.type);
                  const task = ev.type === "edit" ? EDIT_TASK_OPTIONS.find(t => t.key === ev.editTask) : null;
                  const linkedReels = (ev.reelIds || []).map(id => reels.find(r => r.id === id)).filter(Boolean);
                  return (
                    <div key={ev.id} className="flex items-center gap-2 rounded-lg px-2.5 py-1.5" style={{ background: "#fff" }}>
                      <span className="rounded-full shrink-0" style={{ width: 10, height: 10, background: staffColor(ev.staffId) }} />
                      <div className="min-w-0 flex-1">
                        <p className="text-xs font-semibold">
                          {staff?.name || "不明"} ・ {type?.label}{task && task.key !== "all" ? `（${task.label}）` : ""}
                          {(ev.startTime || ev.endTime) ? ` ・ ${ev.startTime || ""}${ev.endTime ? "〜" + ev.endTime : ""}` : ""}
                        </p>
                        <p className="text-[11px] truncate" style={{ color: "#8B897F" }}>
                          {linkedReels.length > 0 ? linkedReels.map(r => r.theme || "動画").join("・") : (ev.note || "メモなし")}
                        </p>
                      </div>
                      <button onClick={() => setSelectedStaffId(ev.staffId)} className="text-[11px] font-semibold shrink-0" style={{ color: "#5F5E5A" }}>編集</button>
                    </div>
                  );
                })}
              </div>
            );
          })()}
          {(() => {
            const dueReels = reels.filter(r => r.postPlanDate === selectedDate && r.completedStages < 5);
            if (dueReels.length === 0) return null;
            return (
              <div className="mt-3 pt-2" style={{ borderTop: "1px dashed #D7C7F0" }}>
                <p className="text-xs font-bold mb-1.5" style={{ color: "#6B3FA0" }}>投稿する案件（{dueReels.length}件）</p>
                <div className="space-y-1.5">
                  {dueReels.map(r => {
                    const c = clients.find(x => x.id === r.clientId);
                    return (
                      <button key={r.id} onClick={() => goToReelStage(r)} className="w-full text-left flex items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-black/5" style={{ background: "#fff" }}>
                        <span className="rounded-full shrink-0" style={{ width: 10, height: 10, background: postDeadlineColor(r) }} />
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-semibold break-words">{c?.companyName} ・ {r.theme || "テーマ未設定"}</p>
                          <p className="text-[11px]" style={{ color: "#8B897F" }}>{postDeadlineStageLabel(r)}</p>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })()}
        </div>
      )}

      {selectedStaff && (
        <div className="rounded-xl p-3 mb-3" style={{ background: "#FDE7F2" }}>
          <div className="flex items-center justify-between mb-2">
            <p className="text-xs font-bold" style={{ color: "#96185E" }}>{selectedStaff.name}さんのスケジュール一覧（過去分も編集・削除できます）</p>
            <button onClick={() => { setSelectedStaffId(null); cancelEditEvent(); }} className="text-xs" style={{ color: "#96185E" }}><X size={14} /></button>
          </div>
          {staffSchedule.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>予定はありません。</p>}
          <div className="space-y-1.5">
            {staffSchedule.map(ev => {
              const type = EVENT_TYPES.find(t => t.key === ev.type);
              const linkedReels = (ev.reelIds || []).map(id => reels.find(r => r.id === id)).filter(Boolean);
              const isPast = ev.endDate && ev.endDate < todayStr;
              const isEditing = editingEventId === ev.id;

              if (isEditing) {
                return (
                  <div key={ev.id} className="rounded-lg p-2.5 space-y-1.5" style={{ background: "#fff", border: "1px solid #D6248A" }}>
                    <div className="grid grid-cols-2 gap-1.5">
                      <TextInput type="date" value={editForm.startDate} onChange={e => setEditForm(f => ({ ...f, startDate: e.target.value }))} />
                      <TextInput type="date" value={editForm.endDate} onChange={e => setEditForm(f => ({ ...f, endDate: e.target.value }))} disabled={editForm.type === "shoot"} />
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      <TextInput type="time" step={600} value={editForm.startTime || ""} onChange={e => setEditForm(f => ({ ...f, startTime: e.target.value }))} placeholder="開始時刻" />
                      <TextInput type="time" step={600} value={editForm.endTime || ""} onChange={e => setEditForm(f => ({ ...f, endTime: e.target.value }))} placeholder="終了時刻" />
                    </div>
                    <select value={editForm.staffId} onChange={e => setEditForm(f => ({ ...f, staffId: e.target.value }))} className={inputCls} style={{ ...inputStyle, fontSize: 11 }}>
                      {users.filter(u => editForm.type === "shoot" ? (u.roles || []).includes("shooter") : (u.roles || []).includes("editor")).map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                    </select>
                    {editForm.type === "edit" && (
                      <select value={editForm.editTask || "all"} onChange={e => setEditForm(f => ({ ...f, editTask: e.target.value }))} className={inputCls} style={{ ...inputStyle, fontSize: 11 }}>
                        {EDIT_TASK_OPTIONS.map(t => <option key={t.key} value={t.key}>{t.label}</option>)}
                      </select>
                    )}
                    {editForm.type === "edit" && (
                      <div className="max-h-24 overflow-y-auto rounded-lg border p-1.5 space-y-1" style={{ borderColor: "#DEDACD" }}>
                        {editableReels.map(r => (
                          <label key={r.id} className="flex items-center gap-1.5 text-[11px] cursor-pointer">
                            <input type="checkbox" checked={editForm.reelIds.includes(r.id)} onChange={() => setEditForm(f => ({ ...f, reelIds: toggleReelId(f.reelIds, r.id) }))} />
                            <span className="truncate">{reelLabel(r)}</span>
                          </label>
                        ))}
                      </div>
                    )}
                    <TextInput value={editForm.note} onChange={e => setEditForm(f => ({ ...f, note: e.target.value }))} placeholder="メモ" style={{ fontSize: 11 }} />
                    <div className="flex items-center gap-2 justify-end">
                      <button onClick={cancelEditEvent} className="text-[11px] font-semibold px-2.5 py-1 rounded-lg border" style={{ borderColor: "#DEDACD" }}>キャンセル</button>
                      <ConfirmButton onConfirm={saveEditEvent} className="text-[11px] font-semibold px-2.5 py-1 rounded-lg text-white" style={{ background: "#D6248A" }}>保存する</ConfirmButton>
                    </div>
                  </div>
                );
              }

              return (
                <div key={ev.id} className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5" style={{ background: "#fff", opacity: isPast ? 0.55 : 1 }}>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold flex items-center gap-1.5 flex-wrap">
                      <span className="rounded px-1.5 py-0.5 text-white" style={{ background: type?.color, fontSize: 10 }}>{type?.label}</span>
                      {ev.type === "edit" && ev.editTask && ev.editTask !== "all" && <span className="rounded px-1.5 py-0.5" style={{ background: "#EDEBE4", fontSize: 10 }}>{EDIT_TASK_OPTIONS.find(t => t.key === ev.editTask)?.label}</span>}
                      {ev.startDate}{ev.endDate && ev.endDate !== ev.startDate ? ` 〜 ${ev.endDate}` : ""}
                      {(ev.startTime || ev.endTime) && ` ${ev.startTime || ""}${ev.endTime ? "〜" + ev.endTime : ""}`}
                    </p>
                    <p className="text-[11px] truncate" style={{ color: "#8B897F" }}>
                      {linkedReels.length > 0
                        ? linkedReels.map(r => r.theme || "動画").join("・")
                        : (ev.note || "メモなし")}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button onClick={() => startEditEvent(ev)} className="text-[11px] font-semibold" style={{ color: "#5F5E5A" }}>編集</button>
                    {confirmDeleteEventId === ev.id ? (
                      <>
                        <button onClick={() => { removeEvent(ev.id); setConfirmDeleteEventId(null); }} className="text-[11px] font-semibold px-2 py-0.5 rounded text-white" style={{ background: "#A32D2D" }}>本当に削除</button>
                        <button onClick={() => setConfirmDeleteEventId(null)} className="text-[11px]" style={{ color: "#8B897F" }}>キャンセル</button>
                      </>
                    ) : (
                      <button onClick={() => setConfirmDeleteEventId(ev.id)} className="text-[11px]" style={{ color: "#A32D2D" }}>削除</button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="flex items-center justify-between mb-2">
        <button onClick={() => shiftMonth(-1)}><ChevronLeft size={16} /></button>
        <span className="text-sm font-semibold">{monthLabel(month)}</span>
        <button onClick={() => shiftMonth(1)}><ChevronRight size={16} /></button>
      </div>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 mb-2 p-2 rounded-lg" style={{ background: "#FAF8F3" }}>
        <span className="text-[10px] font-semibold" style={{ color: "#8B897F" }}>投稿予定の色分け：</span>
        {POST_DEADLINE_STAGES.map(s => (
          <span key={s.key} className="flex items-center gap-1 text-[10px] font-semibold" style={{ color: s.color }}>
            <span className="rounded-full shrink-0" style={{ width: 8, height: 8, background: s.color }} /> {s.label}
          </span>
        ))}
      </div>
      <div className="grid grid-cols-7 gap-1 mb-1">
        {["日", "月", "火", "水", "木", "金", "土"].map(w => <div key={w} className="text-center text-[11px] font-semibold" style={{ color: "#8B897F" }}>{w}</div>)}
      </div>
      <div className="grid grid-cols-7 gap-1">
        {cells.map((day, i) => {
          if (!day) return <div key={i} />;
          const ds = dateStr(day);
          const dayEvents = eventsOnDay(day);
          const weekday = new Date(y, m - 1, day).getDay();
          const postingClients = clients.filter(c => (c.postDays || []).includes(weekday));
          return (
            <div key={i} className="rounded-lg p-1" style={{ minHeight: 64, background: ds === todayStr ? "#FDE7F2" : "#FAF8F3", border: ds === todayStr ? "1px solid #D6248A" : "1px solid transparent" }}>
              <button onClick={() => setSelectedDate(ds)} className="text-[11px] font-semibold hover:underline" style={{ color: "#5F5E5A" }}>{day}</button>
              <div className="space-y-0.5 mt-0.5">
                {dayEvents.slice(0, 3).map(ev => {
                  const staff = users.find(u => u.id === ev.staffId);
                  const type = EVENT_TYPES.find(t => t.key === ev.type);
                  const linkedReels = (ev.reelIds || []).map(id => reels.find(r => r.id === id)).filter(Boolean);
                  const timeLabel = (ev.startTime || ev.endTime) ? `${ev.startTime || ""}${ev.endTime ? "〜" + ev.endTime : ""}` : "";
                  const label = `${staff?.name || "?"}${timeLabel ? " " + timeLabel : ""}`;
                  const hasLink = ev.type !== "edit" && linkedReels.length > 0 && onGoReels;
                  const tooltip = `${type?.label} ・ ${staff?.name || ""}${timeLabel ? " ・ " + timeLabel : ""}${linkedReels.length ? " ・ " + linkedReels.map(r => r.theme || "動画").join("、") : ""}${ev.note ? " ・ " + ev.note : ""}${hasLink ? "（クリックで動画を開く）" : "（クリックでスケジュール一覧を表示）"}`;
                  return (
                    <div key={ev.id} onClick={() => hasLink ? onGoReels(linkedReels[0].clientId) : setSelectedStaffId(ev.staffId)} title={tooltip} className="text-[9px] px-1 py-0.5 rounded truncate cursor-pointer" style={{ background: staffColor(ev.staffId), color: "#fff", borderLeft: ev.type === "shoot" ? "2px solid #fff" : "none" }}>
                      {type?.label}：{label}
                    </div>
                  );
                })}
              </div>
              {(() => {
                const dueReels = reels.filter(r => r.postPlanDate === ds && r.completedStages < 5);
                if (dueReels.length === 0) return null;
                return (
                  <div className="space-y-0.5 mt-0.5">
                    {dueReels.slice(0, 2).map(r => {
                      const c = clients.find(x => x.id === r.clientId);
                      return (
                        <div
                          key={r.id}
                          onClick={() => goToReelStage(r)}
                          title={`投稿予定：${c?.companyName || ""} ・ ${r.theme || "動画"} ・ ${postDeadlineStageLabel(r)}（クリックで該当箇所へ）`}
                          className="text-[9px] px-1 py-0.5 rounded truncate cursor-pointer flex items-center gap-0.5"
                          style={{ background: postDeadlineColor(r), color: "#fff" }}
                        >
                          <Send size={8} /> {c?.companyName || ""}：{r.theme || "動画"}
                        </div>
                      );
                    })}
                    {dueReels.length > 2 && (
                      <div onClick={() => goToReelStage(dueReels[2])} className="text-[9px] cursor-pointer font-semibold" style={{ color: "#D6248A" }}>
                        +{dueReels.length - 2}件
                      </div>
                    )}
                  </div>
                );
              })()}
              {postingClients.length > 0 && (
                <div className="flex flex-wrap gap-0.5 mt-1 pt-1" style={{ borderTop: "1px dashed #DEDACD" }} title={`投稿予定：${postingClients.map(c => c.companyName).join("、")}`}>
                  {postingClients.slice(0, 6).map(c => (
                    <span key={c.id} className="rounded-full" style={{ width: 6, height: 6, background: "#6B3FA0" }} />
                  ))}
                  {postingClients.length > 6 && <span className="text-[8px]" style={{ color: "#6B3FA0" }}>+{postingClients.length - 6}</span>}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function DashboardPage({ clients: allClients, reels: allReels, setReels, users, currentUser, finance, boardPosts, setBoardPosts, calendarEvents, setCalendarEvents, onGoReels, onGoReelDetail, onGoTaskSection }) {
  // 契約中でないクライアント（停止中・解約中）は、ダッシュボードの表示から除外する
  const clients = allClients.filter(c => (c.contractStatus || "active") === "active");
  const activeClientIds = new Set(clients.map(c => c.id));
  const reels = allReels.filter(r => activeClientIds.has(r.clientId));
  const ym = currentYearMonth();
  const totalReels = reels.length;
  const posted = reels.filter(r => r.completedStages >= 5).length;
  const inProgress = totalReels - posted;
  const overdue = reels.filter(r => r.completedStages < 5 && r.yearMonth < ym);
  const editors = users.filter(u => (u.roles || []).includes("editor"));
  const directors = users.filter(u => (u.roles || []).includes("director"));
  // ①カット・②初稿の担当者候補（登録メンバー + AI社員）
  const cutDraftAssigneeOptions = [...editors, { id: AI_STAFF_ID, name: "AI社員" }];

  // 「編集中」「修正依頼」「修正チェック」共通の絞り込み（スタッフ・クライアント）
  const [dashStaffFilter, setDashStaffFilter] = useState("");
  const [dashClientFilter, setDashClientFilter] = useState("");
  const reelMatchesDashFilter = (r) => {
    if (dashClientFilter && r.clientId !== dashClientFilter) return false;
    if (dashStaffFilter) {
      const involved = [r.cutEditorId, r.draftAssigneeId, r.editorSecondaryId, r.postAssigneeId, r.assignedStaffId];
      if (!involved.includes(dashStaffFilter)) return false;
    }
    return true;
  };
  const DashFilterBar = () => (
    <div className="flex items-center gap-2 mb-3 flex-wrap">
      <select value={dashStaffFilter} onChange={e => setDashStaffFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 160 }}>
        <option value="">スタッフ（全員）</option>
        {users.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
      </select>
      <select value={dashClientFilter} onChange={e => setDashClientFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 180 }}>
        <option value="">クライアント（全て）</option>
        {clients.map(c => <option key={c.id} value={c.id}>{c.companyName}</option>)}
      </select>
      {(dashStaffFilter || dashClientFilter) && (
        <button onClick={() => { setDashStaffFilter(""); setDashClientFilter(""); }} className="text-xs font-semibold" style={{ color: "#A32D2D" }}>絞り込みを解除</button>
      )}
    </div>
  );

  const stats = [
    { label: "登録クライアント", value: clients.length, icon: Building2, tone: "gray" },
    { label: "今月の動画本数", value: reels.filter(r => r.yearMonth === ym).length, icon: Video, tone: "coral" },
    { label: "投稿済み", value: posted, icon: CircleCheck, tone: "teal" },
    { label: "制作中", value: inProgress, icon: Clock, tone: "amber" },
  ];

  // 編集指示が記入され、①②のいずれかの担当者がまだ決まっていない動画
  // 工程キー → カレンダー登録用のタスク名
  const ROLE_TASK_KEY = { cutEditorId: "cut", draftAssigneeId: "draft" };
  const rolePickupList = (roleKey, prereqKey) => {
    return reels.filter(r => r.completedStages >= 2 && r.completedStages < 5 && r.editInstructions && !r[roleKey] && (!prereqKey || r[prereqKey]))
      .sort((a, b) => (a.deadline || "9999-99-99").localeCompare(b.deadline || "9999-99-99"));
  };
  const cutPickupList = rolePickupList("cutEditorId");
  const draftPickupList = rolePickupList("draftAssigneeId", "cutDone");

  const [rolePickupChoice, setRolePickupChoice] = useState({});
  const rolePickKey = (roleKey, reelId) => `${roleKey}:${reelId}`;
  const getRolePickup = (roleKey, reelId) => rolePickupChoice[rolePickKey(roleKey, reelId)] || { editorId: "", startDate: "", endDate: "", startTime: "", endTime: "" };
  const setRolePickup = (roleKey, reelId, patch) => setRolePickupChoice(prev => ({ ...prev, [rolePickKey(roleKey, reelId)]: { ...getRolePickup(roleKey, reelId), ...patch } }));
  const confirmRolePickup = (roleKey, reelId) => {
    const choice = getRolePickup(roleKey, reelId);
    if (!choice.editorId) return;
    const endDate = choice.endDate || choice.startDate;
    setReels(prev => prev.map(r => {
      if (r.id !== reelId) return r;
      const patch = { ...r, [roleKey]: choice.editorId };
      if (choice.startDate) { patch.editStartDate = choice.startDate; patch.editEndDate = endDate; }
      return patch;
    }));
    if (choice.startDate) syncRoleCalendar(setCalendarEvents, reelId, ROLE_TASK_KEY[roleKey], choice.editorId, choice.startDate, endDate, choice.startTime, choice.endTime);
    setRolePickupChoice(prev => ({ ...prev, [rolePickKey(roleKey, reelId)]: { editorId: "", startDate: "", endDate: "", startTime: "", endTime: "" } }));
  };

  // 編集中：①または②の担当者が割り当て済みで未完了の動画
  const inProgressReels = reels.filter(r => r.completedStages >= 2 && r.completedStages < 5 && r.editInstructions && !r.checkSubmitted
    && (r.cutEditorId || r.draftAssigneeId || r.editorSecondaryId) && reelMatchesDashFilter(r))
    .sort((a, b) => (a.deadline || "9999-99-99").localeCompare(b.deadline || "9999-99-99"));

  const updateReelField = (reelId, patch) => setReels(prev => prev.map(r => r.id === reelId ? { ...r, ...patch } : r));
  const toggleCutDoneInline = (r) => {
    if (!r.cutDone && !r.cutEditorId) return;
    const nextDone = !r.cutDone;
    const patch = { cutDone: nextDone };
    if (!nextDone) {
      patch.draftDone = false;
      if (r.completedStages >= 3) patch.completedStages = 2;
    } else if (r.draftDone) {
      patch.completedStages = Math.max(r.completedStages, 3);
    }
    updateReelField(r.id, patch);
  };
  const toggleDraftDoneInline = (r) => {
    if (!r.draftDone && !(r.draftAssigneeId && r.cutDone)) return;
    const nextDone = !r.draftDone;
    const patch = { draftDone: nextDone };
    if (nextDone) patch.completedStages = Math.max(r.completedStages, 3);
    else if (r.completedStages >= 3) patch.completedStages = 2;
    updateReelField(r.id, patch);
  };
  const submitCheckInline = (r) => {
    if (r.checkSubmitted) {
      updateReelField(r.id, { checkSubmitted: false, checkSubmittedAt: null, completedStages: Math.min(r.completedStages, 3), clientConfirmed: false, clientConfirmedAt: null });
      return;
    }
    if (!canSubmitCheck(r)) return;
    updateReelField(r.id, { checkSubmitted: true, checkSubmittedAt: new Date().toISOString(), completedStages: Math.max(r.completedStages, 4) });
  };

  // 一括でチェック担当者を指定（①カット・②初稿がすべて完了した動画）
  const needsChecker = reels.filter(r => r.cutDone && r.draftDone && !r.editorSecondaryId && r.completedStages < 5);

  const [selectedForBulk, setSelectedForBulk] = useState([]);
  const [bulkChecker, setBulkChecker] = useState("");
  const [checkerChoice, setCheckerChoice] = useState({});
  const getCheckerChoice = (reelId) => checkerChoice[reelId] || { editorId: "", startDate: "", endDate: "", startTime: "", endTime: "" };
  const setCheckerChoiceField = (reelId, patch) => setCheckerChoice(prev => ({ ...prev, [reelId]: { ...getCheckerChoice(reelId), ...patch } }));
  const confirmIndividualChecker = (reelId) => {
    const choice = getCheckerChoice(reelId);
    if (!choice.editorId) return;
    const endDate = choice.endDate || choice.startDate;
    setReels(prev => prev.map(r => r.id === reelId ? { ...r, editorSecondaryId: choice.editorId } : r));
    if (choice.startDate) syncRoleCalendar(setCalendarEvents, reelId, "check", choice.editorId, choice.startDate, endDate, choice.startTime, choice.endTime);
    setCheckerChoice(prev => ({ ...prev, [reelId]: { editorId: "", startDate: "", endDate: "", startTime: "", endTime: "" } }));
  };
  const toggleBulk = (id) => setSelectedForBulk(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  const applyBulkChecker = () => {
    if (!bulkChecker || selectedForBulk.length === 0) return;
    setReels(prev => prev.map(r => selectedForBulk.includes(r.id) ? { ...r, editorSecondaryId: bulkChecker } : r));
    setSelectedForBulk([]);
    setBulkChecker("");
  };

  // 掲示板
  const [boardTheme, setBoardTheme] = useState("");
  const [boardText, setBoardText] = useState("");
  const [boardAuthorId, setBoardAuthorId] = useState(currentUser.id);
  const postBoard = () => {
    if (!boardText.trim()) return;
    const author = users.find(u => u.id === boardAuthorId) || currentUser;
    setBoardPosts(prev => [{ id: uid("post"), authorId: author.id, authorName: author.name, theme: boardTheme.trim(), content: boardText.trim(), createdAt: new Date().toISOString(), readBy: [] }, ...prev]);
    setBoardTheme("");
    setBoardText("");
  };
  const deleteBoard = (id) => setBoardPosts(prev => prev.filter(p => p.id !== id));
  const toggleReadBoard = (id) => {
    setBoardPosts(prev => prev.map(p => {
      if (p.id !== id) return p;
      const readBy = p.readBy || [];
      const already = readBy.includes(currentUser.id);
      return { ...p, readBy: already ? readBy.filter(uid2 => uid2 !== currentUser.id) : [...readBy, currentUser.id] };
    }));
  };
  const [openReadStatusId, setOpenReadStatusId] = useState(null);
  const [editingBoardId, setEditingBoardId] = useState(null);
  const [editBoardTheme, setEditBoardTheme] = useState("");
  const [editBoardText, setEditBoardText] = useState("");
  const startEditBoard = (p) => {
    setEditingBoardId(p.id);
    setEditBoardTheme(p.theme || "");
    setEditBoardText(p.content || "");
  };
  const cancelEditBoard = () => setEditingBoardId(null);
  const saveEditBoard = (id) => {
    if (!editBoardText.trim()) return;
    setBoardPosts(prev => prev.map(p => p.id === id ? { ...p, theme: editBoardTheme.trim(), content: editBoardText.trim() } : p));
    setEditingBoardId(null);
  };
  const sortedBoardPosts = [...boardPosts].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  return (
    <div>
      <h2 style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 20, fontWeight: 700 }} className="mb-1">ダッシュボード</h2>
      <p className="text-sm mb-4" style={{ color: "#8B897F" }}>{currentUser.name}さん（{roleLabels(currentUser.roles)}） こんにちは。</p>

      <div className="rounded-2xl p-5 mb-6" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
        <p className="font-bold mb-3" style={{ fontFamily: "'Space Grotesk', sans-serif" }}>全体の進行状況</p>
        <div className="flex items-center justify-between flex-wrap gap-4">
          {STAGES.map((s, i) => {
            const doneCount = reels.filter(r => r.completedStages > i).length;
            const notDoneCount = totalReels - doneCount;
            return (
              <div key={s.key} className="text-center">
                <div className="mx-auto rounded-full flex items-center justify-center mb-1" style={{ width: 40, height: 40, background: "#FAF8F3" }}>
                  <s.icon size={17} color="#5F5E5A" />
                </div>
                <p className="text-lg font-bold">{doneCount}<span className="text-xs font-normal" style={{ color: "#8B897F" }}> 完了</span></p>
                <p className="text-xs font-semibold" style={{ color: "#A32D2D" }}>{notDoneCount} 未完了</p>
                <p className="text-[11px] mt-0.5" style={{ color: "#8B897F" }}>{s.label}</p>
              </div>
            );
          })}
        </div>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
        {stats.map(s => (
          <div key={s.label} className="rounded-2xl p-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
            <s.icon size={18} color="#8B897F" />
            <p className="text-2xl font-bold mt-2" style={{ fontFamily: "'Space Grotesk', sans-serif" }}>{s.value}</p>
            <p className="text-xs mt-0.5" style={{ color: "#8B897F" }}>{s.label}</p>
          </div>
        ))}
      </div>

      {(() => {
        const todayStr = new Date().toISOString().slice(0, 10);
        const activeToday = calendarEvents.filter(e => e.startDate <= todayStr && e.endDate >= todayStr);
        const activeStaffIds = new Set(activeToday.map(e => e.staffId));
        return (
          <div className="grid md:grid-cols-2 gap-4 mb-6">
            <div className="rounded-2xl p-5" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
              <p className="font-bold mb-3 flex items-center gap-1.5" style={{ fontFamily: "'Space Grotesk', sans-serif" }}><UserCheck size={16} color="#D6248A" /> 本日稼働中のスタッフ（{activeToday.length}件）</p>
              {activeToday.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>本日、予定が入っているスタッフはいません。</p>}
              <div className="flex flex-wrap gap-2">
                {activeToday.map(ev => {
                  const staff = users.find(u => u.id === ev.staffId);
                  const type = EVENT_TYPES.find(t => t.key === ev.type);
                  const task = ev.type === "edit" ? EDIT_TASK_OPTIONS.find(t => t.key === ev.editTask) : null;
                  const linkedReels = (ev.reelIds || []).map(id => reels.find(r => r.id === id)).filter(Boolean);
                  return (
                    <div key={ev.id} className="rounded-xl px-3 py-2 flex items-center gap-2" style={{ background: "#FAF8F3" }}>
                      <span className="rounded-full flex items-center justify-center shrink-0" style={{ width: 26, height: 26, background: staffColor(ev.staffId), color: "#fff", fontSize: 11, fontWeight: 700 }}>
                        {(staff?.name || "?").slice(0, 1)}
                      </span>
                      <div className="text-xs">
                        <p className="font-semibold">{staff?.name || "不明"}</p>
                        <p style={{ color: "#8B897F" }}>
                          {type?.label}{task && task.key !== "all" ? `（${task.label}）` : ""}
                          {(ev.startTime || ev.endTime) ? ` ・ ${ev.startTime || ""}${ev.endTime ? "〜" + ev.endTime : ""}` : ""}
                          {linkedReels.length > 0 ? ` ・ ${linkedReels[0].theme || "動画"}${linkedReels.length > 1 ? `他${linkedReels.length - 1}件` : ""}` : ""}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="rounded-2xl p-5" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
              <p className="font-bold mb-3 flex items-center gap-1.5" style={{ fontFamily: "'Space Grotesk', sans-serif" }}><Users size={16} color="#D6248A" /> 登録スタッフ一覧（{users.length}人）</p>
              <div className="space-y-3">
                {["admin", "shooter", "editor", "designer"].map(roleKey => {
                  const roleInfo = ROLES.find(r => r.key === roleKey);
                  const staffInRole = users.filter(u => (u.roles || []).includes(roleKey));
                  return (
                    <div key={roleKey}>
                      <p className="text-[11px] font-bold mb-1.5 flex items-center gap-1" style={{ color: "#5F5E5A" }}>
                        <roleInfo.icon size={12} /> {roleInfo.label}（{staffInRole.length}）
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {staffInRole.length === 0 && <p className="text-[11px]" style={{ color: "#A9A79C" }}>―</p>}
                        {staffInRole.map(u => {
                          const isActive = activeStaffIds.has(u.id);
                          return (
                            <div key={u.id} className="rounded-lg px-2 py-1 flex items-center gap-1.5" style={{ background: isActive ? "#FBE4F1" : "#FAF8F3" }}>
                              <span className="rounded-full flex items-center justify-center shrink-0" style={{ width: 18, height: 18, background: staffColor(u.id), color: "#fff", fontSize: 9, fontWeight: 700 }}>
                                {u.name.slice(0, 1)}
                              </span>
                              <p className="text-[11px] font-semibold whitespace-nowrap">{u.name}{isActive ? " ・ 稼働中" : ""}</p>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        );
      })()}

      <CalendarWidget events={calendarEvents} setEvents={setCalendarEvents} users={users} reels={reels} setReels={setReels} clients={clients} onGoReels={onGoReels} onGoTaskSection={onGoTaskSection} />

      <div className="rounded-2xl p-5 mb-6" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
        <p className="font-bold mb-3 flex items-center gap-1.5" style={{ fontFamily: "'Space Grotesk', sans-serif" }}><Megaphone size={16} color="#D6248A" /> 掲示板（情報共有）</p>
        <div className="flex items-center gap-2 mb-2 flex-wrap">
          <div className="flex-1 min-w-[160px] flex items-center gap-1">
            <TextInput value={boardTheme} onChange={e => setBoardTheme(e.target.value)} placeholder="テーマ（例：連絡・相談・お知らせ）" />
            <VoiceInputButton
              onResult={(text) => {
                const cur = boardTheme || "";
                setBoardTheme(cur ? `${cur} ${text}` : text);
              }}
            />
          </div>
          <select value={boardAuthorId} onChange={e => setBoardAuthorId(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 160 }}>
            {users.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </div>
        <div className="flex items-start gap-2 mb-3">
          <TextArea rows={2} value={boardText} onChange={e => setBoardText(e.target.value)} placeholder="スタッフ全員に共有したい連絡事項を書き込む" />
          <VoiceInputButton
            onResult={(text) => {
              const cur = boardText || "";
              setBoardText(cur ? `${cur} ${text}` : text);
            }}
          />
          <button onClick={postBoard} disabled={!boardText.trim()} className="shrink-0 text-sm font-semibold px-4 py-2 rounded-lg text-white disabled:opacity-40" style={{ background: "#D6248A" }}>投稿</button>
        </div>
        <div className="space-y-2 max-h-80 overflow-y-auto">
          {boardPosts.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>まだ投稿はありません。</p>}
          {sortedBoardPosts.map(p => {
            const readBy = p.readBy || [];
            const iRead = readBy.includes(currentUser.id);
            const readUsers = users.filter(u => readBy.includes(u.id));
            const unreadUsers = users.filter(u => !readBy.includes(u.id));
            const showStatus = openReadStatusId === p.id;
            const canManage = p.authorId === currentUser.id || (currentUser.roles || []).includes("admin");
            const isEditing = editingBoardId === p.id;
            return (
              <div key={p.id} className="rounded-xl p-3" style={{ background: "#FAF8F3" }}>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <p className="text-xs font-semibold">{p.authorName}</p>
                    {p.theme && !isEditing && <Badge tone="coral">{p.theme}</Badge>}
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px]" style={{ color: "#8B897F" }}>{timeAgo(p.createdAt)}</span>
                    {canManage && !isEditing && (
                      <>
                        <button onClick={() => startEditBoard(p)} className="text-[11px]" style={{ color: "#5F5E5A" }}>編集</button>
                        <ConfirmButton onConfirm={() => deleteBoard(p.id)} className="text-[11px]" style={{ color: "#A32D2D" }}>削除</ConfirmButton>
                      </>
                    )}
                  </div>
                </div>
                {isEditing ? (
                  <div className="mt-1.5 space-y-1.5">
                    <TextInput value={editBoardTheme} onChange={e => setEditBoardTheme(e.target.value)} placeholder="テーマ（例：連絡・相談・お知らせ）" />
                    <TextArea rows={2} value={editBoardText} onChange={e => setEditBoardText(e.target.value)} />
                    <div className="flex items-center gap-2">
                      <ConfirmButton onConfirm={() => saveEditBoard(p.id)} disabled={!editBoardText.trim()} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white disabled:opacity-40" style={{ background: "#D6248A" }}>保存する</ConfirmButton>
                      <button onClick={cancelEditBoard} className="text-xs font-semibold px-3 py-1.5 rounded-lg border" style={{ borderColor: "#DEDACD", color: "#5F5E5A" }}>キャンセル</button>
                    </div>
                  </div>
                ) : (
                  <p className="text-sm mt-1 whitespace-pre-wrap"><Linkify text={p.content} /></p>
                )}
                <div className="flex items-center justify-between mt-2 pt-1.5 flex-wrap gap-1.5" style={{ borderTop: "1px dashed #EFEDE4" }}>
                  <button
                    onClick={() => toggleReadBoard(p.id)}
                    className="text-[11px] font-semibold px-2.5 py-1 rounded-lg flex items-center gap-1"
                    style={{ background: iRead ? "#D6F0EA" : "#F0EEE7", color: iRead ? "#0E6B57" : "#8B897F" }}
                  >
                    {iRead ? <CircleCheck size={11} /> : <Circle size={11} />} {iRead ? "既読" : "未読（クリックで既読にする）"}
                  </button>
                  <button onClick={() => setOpenReadStatusId(showStatus ? null : p.id)} className="text-[11px] font-semibold" style={{ color: "#5F5E5A" }}>
                    既読 {readUsers.length}/{users.length}人 {showStatus ? "▲" : "▼"}
                  </button>
                </div>
                {showStatus && (
                  <div className="mt-1.5 text-[11px] space-y-1">
                    <div className="flex flex-wrap gap-1">
                      {readUsers.map(u => <Badge key={u.id} tone="teal">✓ {u.name}</Badge>)}
                    </div>
                    {unreadUsers.length > 0 && (
                      <div className="flex flex-wrap gap-1 mt-1">
                        {unreadUsers.map(u => <Badge key={u.id} tone="gray">未読：{u.name}</Badge>)}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {(["editor", "shooter", "designer", "admin"].some(r => (currentUser.roles || []).includes(r))) && (
        <div id="dashboard-inprogress" className="rounded-2xl p-5 mb-6" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
          <p className="font-bold mb-3 flex items-center gap-1.5" style={{ fontFamily: "'Space Grotesk', sans-serif" }}><Clock size={16} color="#F6934B" /> 編集中（{inProgressReels.length}）</p>
          <DashFilterBar />
          {inProgressReels.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>現在編集中の動画はありません。</p>}

          <div className="grid md:grid-cols-2 gap-1.5 max-h-96 overflow-y-auto pr-1">
            {inProgressReels.map(r => {
              const c = clients.find(x => x.id === r.clientId);
              const rows = [
                { label: "①カット", done: r.cutDone, assigneeId: r.cutEditorId },
                { label: "②初稿", done: r.draftDone, assigneeId: r.draftAssigneeId },
                { label: "③チェック", done: r.checkSubmitted, assigneeId: r.editorSecondaryId },
              ];
              return (
                <div key={r.id} className="rounded-lg p-2" style={{ background: "#FCEEDB" }}>
                  <button onClick={() => onGoReelDetail(r.clientId, r.id)} className="w-full text-left mb-1">
                    <p className="font-semibold text-xs break-words">{r.rush && "🔥 "}{c?.companyName} ・ {r.theme || "テーマ未設定"}</p>
                  </button>
                  <div className="flex items-center gap-1.5 mb-1 flex-wrap"><DeadlineBadges reel={r} /></div>
                  <div className="flex items-center gap-1 flex-wrap">
                    {rows.map((t, i) => {
                      const person = users.find(u => u.id === t.assigneeId) || (t.assigneeId === AI_STAFF_ID ? { name: "AI社員" } : null);
                      const tone = t.done ? { background: "#D6F0EA", color: "#0E6B57" } : person ? { background: "#FCEEDB", color: "#854F0B", border: "1px solid #F0C98A" } : { background: "#F0EEE7", color: "#8B897F" };
                      return (
                        <React.Fragment key={t.label}>
                          <button
                            type="button"
                            onClick={() => onGoReelDetail(r.clientId, r.id)}
                            title="クリックで動画詳細を開く"
                            className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full flex items-center gap-0.5"
                            style={tone}
                          >
                            {t.done ? <CircleCheck size={10} /> : <Circle size={10} />} {t.label}{person ? `：${person.name}` : (t.label === "③チェック" && !r.draftDone) ? "：初稿が未完成" : "：募集中"}
                          </button>
                          {i < rows.length - 1 && <span style={{ color: "#C4A876", fontSize: 9 }}>→</span>}
                        </React.Fragment>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {(["editor", "shooter", "designer", "admin"].some(r => (currentUser.roles || []).includes(r))) && (
        <div id="dashboard-pickup" className="rounded-2xl p-5 mb-6" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
          <p className="font-bold mb-2 flex items-center gap-1.5" style={{ fontFamily: "'Space Grotesk', sans-serif" }}><MessageSquare size={16} color="#D6248A" /> 編集指示一覧</p>
          <div className="rounded-xl px-3 py-2 mb-4 text-center" style={{ background: "#FBE4F1" }}>
            <span className="text-sm font-bold" style={{ color: "#96185E" }}>編集の工程は ①カット → ②初稿 → ③チェック → ④投稿 の順番で進みます</span>
          </div>

          {[
            { roleKey: "cutEditorId", label: "①カット編集者募集中", list: cutPickupList, tone: { color: "#96185E", background: "#FBE4F1" }, btnLabel: "①カットを担当する" },
            { roleKey: "draftAssigneeId", label: "②初稿編集者募集中", list: draftPickupList, tone: { color: "#854F0B", background: "#FCEEDB" }, btnLabel: "②初稿を担当する" },
          ].map((section, sIdx) => (
            <div key={section.roleKey} className={sIdx > 0 ? "mt-3" : ""}>
              <p className="inline-block text-base font-bold mb-2 px-3 py-1.5 rounded-lg" style={{ color: section.tone.color, background: section.tone.background }}>{section.label}</p>
              {section.list.length === 0 && <p className="text-xs mb-4" style={{ color: "#8B897F" }}>担当者待ちの動画はありません。</p>}
              <div className="space-y-1.5 mb-2 max-h-80 overflow-y-auto pr-1">
                {section.list.map(r => {
                  const c = clients.find(x => x.id === r.clientId);
                  const choice = getRolePickup(section.roleKey, r.id);
                  return (
                    <div key={r.id} className="rounded-lg p-2" style={{ background: "#FAF8F3" }}>
                      <div className="flex items-center gap-2 flex-wrap">
                        <button onClick={() => onGoReelDetail(r.clientId, r.id)} className="font-semibold text-xs hover:underline text-left">{r.rush && "🔥 "}{c?.companyName} ・ {r.theme || "（テーマ未設定）"}</button>
                        <DeadlineBadges reel={r} />
                      </div>
                      <p className="text-[11px] mt-0.5 whitespace-pre-wrap line-clamp-3" style={{ color: "#5F5E5A" }}>{r.editInstructions || "編集指示未入力"}</p>
                    {r.referenceVideoUrl && (
                      <a href={r.referenceVideoUrl} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()} className="inline-flex items-center gap-1 mt-1 text-[11px] font-semibold px-2 py-1 rounded-lg" style={{ background: "#F1E9FB", color: "#6B3FA0" }}>
                        <Link2 size={11} /> 参考動画を見る
                      </a>
                    )}
                      <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                        <select value={choice.editorId} onChange={e => setRolePickup(section.roleKey, r.id, { editorId: e.target.value })} className={inputCls} style={{ ...inputStyle, width: 140, fontSize: 11, padding: "5px 8px" }}>
                          <option value="">動画編集者を選択</option>
                          {cutDraftAssigneeOptions.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                        </select>
                        <TextInput type="date" value={choice.startDate} onChange={e => setRolePickup(section.roleKey, r.id, { startDate: e.target.value })} title="開始日（カレンダーに反映されます）" style={{ width: 120, fontSize: 11, padding: "5px 8px" }} />
                        <span className="text-xs shrink-0" style={{ color: "#8B897F" }}>〜</span>
                        <TextInput type="date" value={choice.endDate} onChange={e => setRolePickup(section.roleKey, r.id, { endDate: e.target.value })} title="終了日（省略時は開始日と同じ）" style={{ width: 120, fontSize: 11, padding: "5px 8px" }} />
                        <TextInput type="time" step={600} value={choice.startTime} onChange={e => setRolePickup(section.roleKey, r.id, { startTime: e.target.value })} title="開始時刻（10分刻み・任意）" style={{ width: 95, fontSize: 11, padding: "5px 8px" }} />
                        <span className="text-xs shrink-0" style={{ color: "#8B897F" }}>〜</span>
                        <TextInput type="time" step={600} value={choice.endTime} onChange={e => setRolePickup(section.roleKey, r.id, { endTime: e.target.value })} title="終了時刻（10分刻み・任意）" style={{ width: 95, fontSize: 11, padding: "5px 8px" }} />
                        <VoiceScheduleButton onResult={(fields) => setRolePickup(section.roleKey, r.id, fields)} />
                        <button onClick={() => confirmRolePickup(section.roleKey, r.id)} disabled={!choice.editorId} className="text-[11px] font-semibold px-2.5 py-1.5 rounded-lg text-white disabled:opacity-40" style={{ background: "#D6248A" }}>
                          {section.btnLabel}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}

          {(["editor", "shooter", "designer", "admin"].some(r => (currentUser.roles || []).includes(r))) && (
            <>
              <p className="inline-block text-base font-bold mb-2 mt-3 px-3 py-1.5 rounded-lg" style={{ color: "#0E6B57", background: "#D6F0EA" }}>③チェック担当の指定（①②完了済み）</p>
              {needsChecker.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>対象の動画はありません。</p>}
              {needsChecker.length > 0 && (
                <>
                  <div className="space-y-1.5 mb-3 max-h-80 overflow-y-auto pr-1">
                    {needsChecker.map(r => {
                      const c = clients.find(x => x.id === r.clientId);
                      const names = `①カット：${users.find(u => u.id === r.cutEditorId)?.name || "AI社員"} ・ ②初稿：${users.find(u => u.id === r.draftAssigneeId)?.name || "AI社員"}`;
                      const isAdmin = (currentUser.roles || []).includes("admin");
                      return (
                        <div key={r.id} className="rounded-lg p-2" style={{ background: "#FAF8F3" }}>
                          <div className="flex items-center gap-2 flex-wrap">
                            {isAdmin && <input type="checkbox" checked={selectedForBulk.includes(r.id)} onChange={() => toggleBulk(r.id)} title="一括指定に含める" />}
                            <button onClick={() => onGoReelDetail(r.clientId, r.id)} className="font-semibold text-xs hover:underline text-left">{r.rush && "🔥 "}{c?.companyName} ・ {r.theme || "（テーマ未設定）"}</button>
                            <DeadlineBadges reel={r} />
                          </div>
                          <p className="text-[11px] mt-0.5 truncate" style={{ color: "#8B897F" }}>{names}</p>
                          <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                            <select value={getCheckerChoice(r.id).editorId} onChange={e => setCheckerChoiceField(r.id, { editorId: e.target.value })} className={inputCls} style={{ ...inputStyle, width: 140, fontSize: 11, padding: "5px 8px" }}>
                              <option value="">ディレクターを選択</option>
                              {directors.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                            </select>
                            <TextInput type="date" value={getCheckerChoice(r.id).startDate} onChange={e => setCheckerChoiceField(r.id, { startDate: e.target.value })} title="開始日（カレンダーに反映されます）" style={{ width: 120, fontSize: 11, padding: "5px 8px" }} />
                            <span className="text-xs shrink-0" style={{ color: "#8B897F" }}>〜</span>
                            <TextInput type="date" value={getCheckerChoice(r.id).endDate} onChange={e => setCheckerChoiceField(r.id, { endDate: e.target.value })} title="終了日（省略時は開始日と同じ）" style={{ width: 120, fontSize: 11, padding: "5px 8px" }} />
                            <TextInput type="time" step={600} value={getCheckerChoice(r.id).startTime} onChange={e => setCheckerChoiceField(r.id, { startTime: e.target.value })} title="開始時刻（任意）" style={{ width: 95, fontSize: 11, padding: "5px 8px" }} />
                            <span className="text-xs shrink-0" style={{ color: "#8B897F" }}>〜</span>
                            <TextInput type="time" step={600} value={getCheckerChoice(r.id).endTime} onChange={e => setCheckerChoiceField(r.id, { endTime: e.target.value })} title="終了時刻（任意）" style={{ width: 95, fontSize: 11, padding: "5px 8px" }} />
                            <VoiceScheduleButton onResult={(fields) => setCheckerChoiceField(r.id, fields)} />
                            <button onClick={() => confirmIndividualChecker(r.id)} disabled={!getCheckerChoice(r.id).editorId} className="text-[11px] font-semibold px-2.5 py-1.5 rounded-lg text-white disabled:opacity-40" style={{ background: "#D6248A" }}>
                              ③チェックを担当する
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {(currentUser.roles || []).includes("admin") && (
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs" style={{ color: "#8B897F" }}>チェックを入れた動画をまとめて指定：</span>
                      <select value={bulkChecker} onChange={e => setBulkChecker(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 200 }}>
                        <option value="">チェック担当者を選択</option>
                        {directors.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                      </select>
                      <ConfirmButton onConfirm={applyBulkChecker} disabled={!bulkChecker || selectedForBulk.length === 0} className="text-xs font-semibold px-3 py-2 rounded-lg text-white disabled:opacity-40" style={{ background: "#16171B" }}>選択した{selectedForBulk.length}件に一括指定</ConfirmButton>
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </div>
      )}

      {overdue.length > 0 && (
        <div className="rounded-2xl p-5 mb-6" style={{ background: "#FCEBEB", border: "1px solid #F0A5A5" }}>
          <p className="font-bold mb-2 text-sm" style={{ color: "#A32D2D" }}>先月以前で未完了の動画（{overdue.length}件）</p>
          <div className="space-y-1">
            {overdue.slice(0, 5).map(r => {
              const c = clients.find(x => x.id === r.clientId);
              return (
                <button key={r.id} onClick={() => onGoReelDetail(r.clientId, r.id)} className="w-full text-left text-sm flex items-center justify-between px-3 py-2 rounded-lg bg-white/60 hover:bg-white flex-wrap gap-1">
                  <span>{c?.companyName} ・ {r.theme || "（テーマ未設定）"}</span>
                  <span className="flex items-center gap-1.5 flex-wrap">
                    <DeadlineBadges reel={r} />
                    <Badge tone="amber">{STAGES[r.completedStages]?.label}待ち</Badge>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {(currentUser.roles || []).includes("admin") && finance.length > 0 && (
        <div className="rounded-2xl p-5" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
          <p className="font-bold mb-2 text-sm">今月の入金状況サマリー</p>
          <div className="flex gap-2 flex-wrap">
            <Badge tone="teal">入金済み {clients.filter(c => (finance.find(f => f.clientId === c.id)?.paidMonths || []).includes(ym)).length}</Badge>
            <Badge tone="red">未入金 {clients.filter(c => !(finance.find(f => f.clientId === c.id)?.paidMonths || []).includes(ym)).length}</Badge>
          </div>
        </div>
      )}
    </div>
  );
}

function ResearchPage({ clients, reels, setReels }) {
  const [genre, setGenre] = useState("");
  const [minFollowers, setMinFollowers] = useState("");
  const [minViews, setMinViews] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [history, setHistory] = useState([]);

  const [proposalClientId, setProposalClientId] = useState(clients[0]?.id || "");
  const proposalClient = clients.find(c => c.id === proposalClientId);
  const [purpose, setPurpose] = useState("");
  const [structure, setStructure] = useState("");
  const [shootCount, setShootCount] = useState(3);
  const [proposal, setProposal] = useState("");
  const [loadingProposal, setLoadingProposal] = useState(false);
  const [proposalError, setProposalError] = useState("");

  const [captionClientId, setCaptionClientId] = useState(clients[0]?.id || "");
  const captionClient = clients.find(c => c.id === captionClientId);
  const [captionGenre, setCaptionGenre] = useState("");
  const [captionPurpose, setCaptionPurpose] = useState("");
  const [captionMemo, setCaptionMemo] = useState("");
  const [captionResult, setCaptionResult] = useState("");
  const [captionLoading, setCaptionLoading] = useState(false);
  const [captionError, setCaptionError] = useState("");
  const [selectedReelId, setSelectedReelId] = useState("");
  const [registerStatus, setRegisterStatus] = useState("");
  const clientReels = reels.filter(r => r.clientId === captionClientId);

  const search = async () => {
    setLoading(true);
    setError("");
    try {
      const text = await callApi("/api/trend", { genre, minFollowers, minViews });
      const entry = { id: uid("trend"), genre, minFollowers, minViews, text: text.trim(), createdAt: Date.now() };
      setHistory(prev => [entry, ...prev]);
    } catch (e) {
      setError("検索に失敗しました：" + (e.message || "不明なエラー"));
    } finally {
      setLoading(false);
    }
  };

  const generateProposal = async () => {
    if (!proposalClient) return;
    setLoadingProposal(true);
    setProposalError("");
    setProposal("");
    try {
      const text = await callApi("/api/proposal", {
        clientName: proposalClient.companyName,
        clientBusiness: proposalClient.business,
        clientAppeal: proposalClient.appeal,
        clientPlan: proposalClient.plan,
        purpose, structure, shootCount,
      });
      setProposal(text);
    } catch (e) {
      setProposalError("提案の生成に失敗しました：" + (e.message || "不明なエラー"));
    } finally {
      setLoadingProposal(false);
    }
  };

  const generateCaption = async () => {
    if (!captionClient) return;
    setCaptionLoading(true);
    setCaptionError("");
    setCaptionResult("");
    setRegisterStatus("");
    setSelectedReelId("");
    try {
      const pastCaptions = clientReels.filter(r => r.caption && r.draftDone).map(r => r.caption);
      const text = await callApi("/api/caption", {
        clientName: captionClient.companyName,
        clientBusiness: captionClient.business,
        genre: captionGenre,
        purpose: captionPurpose,
        memo: captionMemo,
        pastCaptions,
      });
      let clean = text.trim();
      const tags = [captionClient.hashtag1, captionClient.hashtag2, captionClient.hashtag3]
        .map(t => (t || "").trim()).filter(Boolean).map(t => t.startsWith("#") ? t : "#" + t);
      if (tags.length) clean = clean + "\n\n" + tags.join("\n");
      setCaptionResult(clean);
    } catch (e) {
      setCaptionError("キャプション生成に失敗しました：" + (e.message || "不明なエラー"));
    } finally {
      setCaptionLoading(false);
    }
  };

  const registerCaptionToReel = () => {
    if (!selectedReelId || !captionResult) return;
    const entry = { id: uid("cap"), text: captionResult, createdAt: Date.now() };
    setReels(prev => prev.map(r => r.id === selectedReelId ? { ...r, captionHistory: [entry, ...(r.captionHistory || [])] } : r));
    setRegisterStatus("登録しました。対象の動画の「生成履歴」から確認・反映できます。");
  };

  return (
    <div>
      <h2 style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 20, fontWeight: 700 }} className="mb-4">リサーチ・企画</h2>

      <div className="rounded-2xl p-5 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
        <p className="font-bold mb-2 flex items-center gap-1.5"><Sparkles size={16} color="#D6248A" /> AI企画提案（トレンドリサーチ）</p>
        <p className="text-xs mb-3" style={{ color: "#8B897F" }}>最新のSNSトレンドをAIが検索し、選択したクライアントの情報・目的・構成をもとに次回撮影の企画・台本案を提案します。</p>
        <Field label="クライアント">
          <select value={proposalClientId} onChange={e => setProposalClientId(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 260 }}>
            <option value="">クライアントを選択</option>
            {clients.map(c => <option key={c.id} value={c.id}>{c.companyName}</option>)}
          </select>
        </Field>
        <div className="grid md:grid-cols-3 gap-x-4">
          <Field label="目的"><TextInput value={purpose} onChange={e => setPurpose(e.target.value)} placeholder="例：新規集客、認知拡大、来店促進" /></Field>
          <Field label="構成・演出の方向性"><TextInput value={structure} onChange={e => setStructure(e.target.value)} placeholder="例：ビフォーアフター、スタッフ紹介" /></Field>
          <Field label="撮影本数"><TextInput type="number" value={shootCount} onChange={e => setShootCount(e.target.value)} min={1} /></Field>
        </div>
        <button onClick={generateProposal} disabled={loadingProposal || !proposalClientId} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 disabled:opacity-50" style={{ background: "#D6248A" }}>
          {loadingProposal ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />} {loadingProposal ? "リサーチ中..." : "企画を提案してもらう"}
        </button>
        {proposalError && <p className="text-xs mt-1" style={{ color: "#A32D2D" }}>{proposalError}</p>}
        {proposal && <div className="mt-2 p-3 rounded-xl text-sm whitespace-pre-wrap" style={{ background: "#FAF8F3", lineHeight: 1.7 }}>{proposal}</div>}
      </div>

      <div className="rounded-2xl p-5 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
        <p className="font-bold mb-2 flex items-center gap-1.5"><Sparkles size={16} color="#D6248A" /> AIキャプション生成</p>
        <p className="text-xs mb-3" style={{ color: "#8B897F" }}>クライアントの過去のキャプションの文体・トーンを踏まえて、ジャンル・目的・動画概要メモをもとにキャプション案を作成します。ここで作った提案は、あとから特定の動画に「使用した提案」として登録できます。</p>
        <Field label="クライアント">
          <select value={captionClientId} onChange={e => { setCaptionClientId(e.target.value); setCaptionResult(""); setSelectedReelId(""); setRegisterStatus(""); }} className={inputCls} style={{ ...inputStyle, width: 260 }}>
            <option value="">クライアントを選択</option>
            {clients.map(c => <option key={c.id} value={c.id}>{c.companyName}</option>)}
          </select>
        </Field>
        <div className="grid md:grid-cols-3 gap-x-4">
          <Field label="ジャンル"><TextInput value={captionGenre} onChange={e => setCaptionGenre(e.target.value)} placeholder="例：美容室、飲食店" /></Field>
          <Field label="目的"><TextInput value={captionPurpose} onChange={e => setCaptionPurpose(e.target.value)} placeholder="例：新規集客、来店促進" /></Field>
        </div>
        <Field label="動画概要メモ"><TextArea rows={3} value={captionMemo} onChange={e => setCaptionMemo(e.target.value)} placeholder="動画の要点・伝えたいことのメモ" /></Field>
        <button onClick={generateCaption} disabled={captionLoading || !captionClientId} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 disabled:opacity-50" style={{ background: "#D6248A" }}>
          {captionLoading ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />} {captionLoading ? "生成中..." : "キャプションを生成"}
        </button>
        {captionError && <p className="text-xs mt-1" style={{ color: "#A32D2D" }}>{captionError}</p>}
        {captionResult && (
          <>
            <div className="mt-2 p-3 rounded-xl text-sm whitespace-pre-wrap" style={{ background: "#FAF8F3", lineHeight: 1.7 }}>{captionResult}</div>
            <div className="mt-2 flex items-center gap-2 flex-wrap">
              <select value={selectedReelId} onChange={e => setSelectedReelId(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 260 }}>
                <option value="">この提案を使用した動画を選択</option>
                {clientReels.map(r => <option key={r.id} value={r.id}>{monthLabel(r.yearMonth)} ・ {r.theme || "（テーマ未設定）"}</option>)}
              </select>
              <button onClick={registerCaptionToReel} disabled={!selectedReelId} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white disabled:opacity-40" style={{ background: "#16171B" }}>
                この動画で使用した提案として登録
              </button>
            </div>
            {registerStatus && <p className="text-xs mt-1" style={{ color: "#0E90B8" }}>{registerStatus}</p>}
          </>
        )}
      </div>

      <div className="rounded-2xl p-5 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
        <p className="font-bold mb-2 flex items-center gap-1.5"><Sparkles size={16} color="#D6248A" /> バズっているショート動画を探す</p>
        <p className="text-xs mb-3" style={{ color: "#8B897F" }}>ジャンルと、フォロワー数・再生数の条件を指定すると、AIがWeb検索を使って条件に近いバズっているInstagramのリールを3つ探します。企画・撮影のアイデア出しにご活用ください。</p>
        <div className="grid md:grid-cols-3 gap-x-4">
          <Field label="ジャンル"><TextInput value={genre} onChange={e => setGenre(e.target.value)} placeholder="例：美容室、飲食店、不動産" /></Field>
          <Field label="フォロワー数（以上）"><TextInput type="number" value={minFollowers} onChange={e => setMinFollowers(e.target.value)} placeholder="例：10000" /></Field>
          <Field label="再生数（以上）"><TextInput type="number" value={minViews} onChange={e => setMinViews(e.target.value)} placeholder="例：100000" /></Field>
        </div>
        <button onClick={search} disabled={loading} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 disabled:opacity-50" style={{ background: "#D6248A" }}>
          {loading ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />} {loading ? "検索中..." : "バズ動画を3つ探す"}
        </button>
        {error && <p className="text-xs mt-1" style={{ color: "#A32D2D" }}>{error}</p>}
      </div>

      {history.length > 0 && (
        <div className="rounded-2xl p-5" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
          <p className="font-bold mb-3">検索結果</p>
          <div className="space-y-2">
            {history.map(p => (
              <div key={p.id} className="rounded-lg p-2.5" style={{ background: "#FAF8F3", border: "1px solid #EFEDE4" }}>
                <div className="flex items-center justify-between mb-1">
                  <span className="text-[11px]" style={{ color: "#8B897F" }}>{p.genre || "ジャンル未指定"} ・ フォロワー{p.minFollowers ? `${p.minFollowers}以上` : "指定なし"} ・ 再生数{p.minViews ? `${p.minViews}以上` : "指定なし"} ・ {timeAgo(p.createdAt)}</span>
                </div>
                <p className="text-xs whitespace-pre-wrap" style={{ lineHeight: 1.6, color: "#5F5E5A" }}>{p.text}</p>
              </div>
            ))}
          </div>
          <p className="text-[11px] mt-2" style={{ color: "#A9A79C" }}>この検索結果は、画面を再読み込みすると消えます。必要なものはメモや動画の企画欄にコピーしてご利用ください。</p>
        </div>
      )}
    </div>
  );
}

function TasksPage({ clients, reels, setReels, users, onGoReels, onGoReelDetail, onGoClient, section, setCalendarEvents }) {
  // 解約中のクライアントは現在進行する作業がないため、絞り込みの選択肢には出さない
  const pickableClients = clients.filter(c => (c.contractStatus || "active") !== "cancelled");
  const showAll = !section;
  const sectionTitle = TASK_SUBSECTIONS.find(s => s.key === section)?.label || "タスク管理";
  const ym = currentYearMonth();
  const editors = users.filter(u => (u.roles || []).includes("editor"));
  const directors = users.filter(u => (u.roles || []).includes("director"));
  const snsStaff = users.filter(u => (u.roles || []).includes("sns"));
  // ①カット・②初稿の担当者候補（登録メンバー + AI社員）。ダッシュボードの編集指示一覧と同じ選択肢
  const cutDraftAssigneeOptions = [...editors, { id: AI_STAFF_ID, name: "AI社員" }];
  // ダッシュボードの編集指示一覧と同じ要領で、初稿未完成一覧から直接①カット・②初稿の担当者と作業日時を指定できるようにする
  const ROLE_TASK_KEY_LOCAL = { cutEditorId: "cut", draftAssigneeId: "draft" };
  const [taskRolePickupChoice, setTaskRolePickupChoice] = useState({});
  const taskRolePickKey = (roleKey, reelId) => `${roleKey}:${reelId}`;
  const getTaskRolePickup = (roleKey, reelId) => taskRolePickupChoice[taskRolePickKey(roleKey, reelId)] || { editorId: "", startDate: "", endDate: "", startTime: "", endTime: "" };
  const setTaskRolePickup = (roleKey, reelId, patch) => setTaskRolePickupChoice(prev => ({ ...prev, [taskRolePickKey(roleKey, reelId)]: { ...getTaskRolePickup(roleKey, reelId), ...patch } }));
  const confirmTaskRolePickup = (roleKey, reelId) => {
    const choice = getTaskRolePickup(roleKey, reelId);
    if (!choice.editorId) return;
    const endDate = choice.endDate || choice.startDate;
    setReels(prev => prev.map(r => {
      if (r.id !== reelId) return r;
      const patch = { ...r, [roleKey]: choice.editorId };
      if (choice.startDate) { patch.editStartDate = choice.startDate; patch.editEndDate = endDate; }
      return patch;
    }));
    if (choice.startDate) syncRoleCalendar(setCalendarEvents, reelId, ROLE_TASK_KEY_LOCAL[roleKey], choice.editorId, choice.startDate, endDate, choice.startTime, choice.endTime);
    setTaskRolePickupChoice(prev => ({ ...prev, [taskRolePickKey(roleKey, reelId)]: { editorId: "", startDate: "", endDate: "", startTime: "", endTime: "" } }));
  };
  // 要チェック一覧から直接③チェック担当（ディレクター）と作業日時を指定できるようにする
  const [taskCheckerChoice, setTaskCheckerChoice] = useState({});
  const getTaskCheckerChoice = (reelId) => taskCheckerChoice[reelId] || { editorId: "", startDate: "", endDate: "", startTime: "", endTime: "" };
  const setTaskCheckerChoiceField = (reelId, patch) => setTaskCheckerChoice(prev => ({ ...prev, [reelId]: { ...getTaskCheckerChoice(reelId), ...patch } }));
  const confirmTaskChecker = (reelId) => {
    const choice = getTaskCheckerChoice(reelId);
    if (!choice.editorId) return;
    const endDate = choice.endDate || choice.startDate;
    setReels(prev => prev.map(r => r.id === reelId ? { ...r, editorSecondaryId: choice.editorId } : r));
    if (choice.startDate) syncRoleCalendar(setCalendarEvents, reelId, "check", choice.editorId, choice.startDate, endDate, choice.startTime, choice.endTime);
    setTaskCheckerChoice(prev => ({ ...prev, [reelId]: { editorId: "", startDate: "", endDate: "", startTime: "", endTime: "" } }));
  };
  const [editorFilter, setEditorFilter] = useState("");
  const [taskStaffFilter, setTaskStaffFilter] = useState("");
  const [taskClientFilter, setTaskClientFilter] = useState("");
  const reelMatchesTaskFilter = (r) => {
    if (taskClientFilter && r.clientId !== taskClientFilter) return false;
    if (taskStaffFilter) {
      const involved = [r.cutEditorId, r.draftAssigneeId, r.editorSecondaryId, r.postAssigneeId, r.assignedStaffId];
      if (!involved.includes(taskStaffFilter)) return false;
    }
    return true;
  };

  const activeReels = reels.filter(r => r.completedStages >= 2 && r.completedStages < 5 && r.editInstructions);

  const shootItems = reels.filter(r => r.completedStages === 0)
    .sort((a, b) => a.yearMonth.localeCompare(b.yearMonth));

  // 編集指示待ち：撮影は完了したが、編集指示（クライアントからの動画依頼内容）がまだ入力されていない動画
  const editInstructionsWaitList = reels.filter(r => r.completedStages === 1 && reelMatchesTaskFilter(r))
    .sort((a, b) => (a.deadline || "9999-99-99").localeCompare(b.deadline || "9999-99-99"));

  // 初期設定タスク（インスタプロフィール・ハイライト・公式LINE・LP）が未完了のクライアント
  const setupClients = clients.map(c => {
    const tasks = getSetupTasks(c);
    const pending = SETUP_TASK_FIELDS.filter(f => tasks[f.key] === "pending");
    if (pending.length === 0) return null;
    return { client: c, pending };
  }).filter(Boolean);

  // ①カット待ち：カットがまだ完了していない動画
  const cutWaitList = activeReels.filter(r => !r.cutDone && reelMatchesTaskFilter(r))
    .sort((a, b) => (a.deadline || "9999-99-99").localeCompare(b.deadline || "9999-99-99"));

  // ②初稿待ち：カットは完了、初稿がまだ完了していない動画
  const draftWaitList = activeReels.filter(r => r.cutDone && !r.draftDone && reelMatchesTaskFilter(r))
    .sort((a, b) => (a.deadline || "9999-99-99").localeCompare(b.deadline || "9999-99-99"));

  // ③チェック待ち：①②がすべて完了し、まだ提出されていない動画
  const checkWaitList = activeReels.filter(r => r.cutDone && r.draftDone && !r.checkSubmitted && reelMatchesTaskFilter(r))
    .sort((a, b) => (a.deadline || "9999-99-99").localeCompare(b.deadline || "9999-99-99"));
  // チェック中一覧：③チェックの担当者がすでに割り当てられ、実際にチェック作業が進んでいる動画
  const checkingList = checkWaitList.filter(r => r.editorSecondaryId);
  // 要チェック一覧：③チェックの担当者がまだ決まっていない動画のみ（担当を決めたらチェック中一覧に移動する）
  const checkUnassignedList = checkWaitList.filter(r => !r.editorSecondaryId);

  // ①カット未完成一覧：①カットがまだ完了していない動画
  const cutIncompleteList = activeReels.filter(r => !r.cutDone && reelMatchesTaskFilter(r))
    .sort((a, b) => (a.deadline || "9999-99-99").localeCompare(b.deadline || "9999-99-99"));
  // 初稿未完成一覧（カット済み）：①カットは完了しているが、②初稿がまだ完了していない動画
  const draftIncompleteList = activeReels.filter(r => r.cutDone && !r.draftDone && reelMatchesTaskFilter(r))
    .sort((a, b) => (a.deadline || "9999-99-99").localeCompare(b.deadline || "9999-99-99"));
  // いずれの一覧も、現在手が空いている工程（①カットが未完了なら①カット、完了済みなら②初稿）の担当が
  // AI社員か編集者かで分けて表示する（登録時の「AI社員に任せる」チェックがそのままここに反映される）
  const draftIncompletePendingRole = (r) => (r.cutDone ? r.draftAssigneeId : r.cutEditorId);
  const aiCutIncompleteList = cutIncompleteList.filter(r => draftIncompletePendingRole(r) === AI_STAFF_ID);
  const editorCutIncompleteList = cutIncompleteList.filter(r => draftIncompletePendingRole(r) !== AI_STAFF_ID);
  const aiDraftIncompleteList = draftIncompleteList.filter(r => draftIncompletePendingRole(r) === AI_STAFF_ID);
  const editorDraftIncompleteList = draftIncompleteList.filter(r => draftIncompletePendingRole(r) !== AI_STAFF_ID);

  // 編集中一覧：②初稿の作業中（①カットは完了・担当者も割当済みで、実際に編集が進んでいる）動画
  const editingList = draftWaitList.filter(r => r.draftAssigneeId);

  // クライアントの確認待ち：③チェックは完了したが、クライアントの確認がまだの動画
  const clientCheckWaitList = reels.filter(r => r.checkSubmitted && !r.clientConfirmed && r.completedStages < 5 && reelMatchesTaskFilter(r))
    .sort((a, b) => (a.deadline || "9999-99-99").localeCompare(b.deadline || "9999-99-99"));

  // ④投稿待ち：クライアントの確認は完了しているが、まだ投稿されていない動画
  const postWaitList = reels.filter(r => r.clientConfirmed && r.completedStages < 5 && reelMatchesTaskFilter(r))
    .sort((a, b) => (a.deadline || "9999-99-99").localeCompare(b.deadline || "9999-99-99"));
  const [copiedId, setCopiedId] = useState("");
  // ④投稿待ちの一覧をコンパクトにするため、投稿URL入力欄は既定で折りたたんでおく
  const [expandedPostUrlIds, setExpandedPostUrlIds] = useState(() => new Set());
  const togglePostUrlExpanded = (id) => setExpandedPostUrlIds(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  // 押し間違い防止のための二回タップ確認（クライアント確認完了・投稿待ちの各ボタン共通）
  const [pendingConfirm, setPendingConfirm] = useState({});
  const confirmKey = (reelId, action) => `${reelId}:${action}`;
  const handleDoubleTap = (reelId, action, onConfirm) => {
    const key = confirmKey(reelId, action);
    if (pendingConfirm[key]) {
      setPendingConfirm(prev => { const next = { ...prev }; delete next[key]; return next; });
      onConfirm();
    } else {
      setPendingConfirm(prev => ({ ...prev, [key]: true }));
      setTimeout(() => {
        setPendingConfirm(prev => {
          if (!prev[key]) return prev;
          const next = { ...prev }; delete next[key]; return next;
        });
      }, 4000);
    }
  };
  const isPendingConfirm = (reelId, action) => !!pendingConfirm[confirmKey(reelId, action)];
  const confirmClientCheck = (r) => {
    setReels(prev => prev.map(x => x.id === r.id ? { ...x, clientConfirmed: true, clientConfirmedAt: new Date().toISOString() } : x));
  };
  const copyCaption = async (r) => {
    try {
      await navigator.clipboard.writeText(r.caption);
      setCopiedId(r.id);
      setTimeout(() => setCopiedId(""), 2000);
    } catch (e) {
      // クリップボードが使えない環境向けのフォールバックは省略
    }
  };

  // 投稿完了一覧（直近1ヶ月のみ）
  const oneMonthAgoStr = (() => { const d = new Date(); d.setDate(d.getDate() - 30); return d.toISOString().slice(0, 10); })();
  const recentPostedList = reels.filter(r => r.completedStages >= 5 && r.postedDate && r.postedDate >= oneMonthAgoStr)
    .sort((a, b) => (b.postedDate || "").localeCompare(a.postedDate || ""));

  // 選択した編集者が現在進めている案件（①カット・②初稿・③チェックいずれかで担当している、未完了の動画すべて）
  const editorCases = editorFilter
    ? reels.filter(r => r.completedStages < 5 && (r.cutEditorId === editorFilter || r.draftAssigneeId === editorFilter || r.editorSecondaryId === editorFilter))
      .sort((a, b) => a.yearMonth.localeCompare(b.yearMonth))
    : [];
  const selectedEditor = editors.find(u => u.id === editorFilter);

  const TaskCard = ({ title, icon: Icon, tone, count, children }) => (
    <div className="rounded-2xl p-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
      <div className="flex items-center justify-between mb-3">
        <p className="text-sm font-bold flex items-center gap-1.5"><Icon size={15} color={tone} /> {title}</p>
        <Badge tone="gray">{count}件</Badge>
      </div>
      <div className="space-y-2">{children}</div>
    </div>
  );

  const roleSummary = (r) => {
    const nameOf = (id) => (id === AI_STAFF_ID ? "AI社員" : users.find(u => u.id === id)?.name) || "未割当";
    const parts = [
      `①カット：${nameOf(r.cutEditorId)}`,
      `②初稿：${nameOf(r.draftAssigneeId)}`,
      `③チェック：${nameOf(r.editorSecondaryId)}`,
      `④投稿：${nameOf(r.postAssigneeId)}`,
    ];
    return parts.join(" ・ ");
  };

  const simpleList = (list, extra) => (
    <>
      {list.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>対象の動画はありません。</p>}
      {list.map(r => {
        const c = clients.find(x => x.id === r.clientId);
        return (
          <button key={r.id} onClick={() => onGoReelDetail(r.clientId, r.id)} className="w-full text-left text-xs p-2.5 rounded-lg hover:bg-black/5" style={{ background: "#FAF8F3" }}>
            <p className="font-semibold">{c?.companyName} ・ {r.theme || "テーマ未設定"}</p>
            <div className="flex items-center gap-1.5 my-0.5 flex-wrap"><DeadlineBadges reel={r} /></div>
            {extra && <p style={{ color: "#8B897F" }}>{extra(r)}</p>}
            <p className="mt-0.5" style={{ color: "#A9A79C", fontSize: 10 }}>{roleSummary(r)}</p>
          </button>
        );
      })}
    </>
  );

  // 初稿未完成一覧の1件分の表示（編集者担当／AI社員担当どちらのグループからも共通で呼び出す）
  const renderDraftIncompleteItem = (r) => {
    const c = clients.find(x => x.id === r.clientId);
    // ①カットが終わっていなければ①カット担当を、終わっていれば②初稿担当を、ダッシュボードの編集指示一覧と同じ要領で指定できるようにする
    const roleKey = r.cutDone ? "draftAssigneeId" : "cutEditorId";
    const roleLabelText = r.cutDone ? "②初稿" : "①カット";
    const choice = getTaskRolePickup(roleKey, r.id);
    return (
      <div key={r.id} className="rounded-lg p-2.5" style={{ background: "#FAF8F3" }}>
        <button onClick={() => onGoReelDetail(r.clientId, r.id)} className="w-full text-left">
          <p className="font-semibold text-xs">{c?.companyName} ・ {r.theme || "テーマ未設定"}</p>
          <div className="flex items-center gap-1.5 my-0.5 flex-wrap">
            <DeadlineBadges reel={r} />
            <Badge tone={r.cutDone ? "teal" : "amber"}>①カット：{r.cutDone ? "完了" : "未完了"}</Badge>
          </div>
          <p className="text-xs" style={{ color: "#8B897F" }}>
            {roleKey === "cutEditorId"
              ? `①カット担当：${users.find(u => u.id === r.cutEditorId)?.name || (r.cutEditorId === AI_STAFF_ID ? "AI社員" : "未割当")}`
              : `②初稿担当：${users.find(u => u.id === r.draftAssigneeId)?.name || (r.draftAssigneeId === AI_STAFF_ID ? "AI社員" : "未割当")}`}
          </p>
        </button>
        <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
          <span className="text-[11px] font-semibold shrink-0" style={{ color: "#5F5E5A" }}>{roleLabelText}担当を指定：</span>
          <select value={choice.editorId} onChange={e => setTaskRolePickup(roleKey, r.id, { editorId: e.target.value })} className={inputCls} style={{ ...inputStyle, width: 130, fontSize: 11, padding: "5px 8px" }}>
            <option value="">動画編集者を選択</option>
            {cutDraftAssigneeOptions.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
          <TextInput type="date" value={choice.startDate} onChange={e => setTaskRolePickup(roleKey, r.id, { startDate: e.target.value })} title="開始日（カレンダーに反映されます）" style={{ width: 115, fontSize: 11, padding: "5px 8px" }} />
          <span className="text-xs shrink-0" style={{ color: "#8B897F" }}>〜</span>
          <TextInput type="date" value={choice.endDate} onChange={e => setTaskRolePickup(roleKey, r.id, { endDate: e.target.value })} title="終了日（省略時は開始日と同じ）" style={{ width: 115, fontSize: 11, padding: "5px 8px" }} />
          <TextInput type="time" step={600} value={choice.startTime} onChange={e => setTaskRolePickup(roleKey, r.id, { startTime: e.target.value })} title="開始時刻（任意）" style={{ width: 90, fontSize: 11, padding: "5px 8px" }} />
          <span className="text-xs shrink-0" style={{ color: "#8B897F" }}>〜</span>
          <TextInput type="time" step={600} value={choice.endTime} onChange={e => setTaskRolePickup(roleKey, r.id, { endTime: e.target.value })} title="終了時刻（任意）" style={{ width: 90, fontSize: 11, padding: "5px 8px" }} />
          <VoiceScheduleButton onResult={(fields) => setTaskRolePickup(roleKey, r.id, fields)} />
          <button onClick={() => confirmTaskRolePickup(roleKey, r.id)} disabled={!choice.editorId} className="text-[11px] font-semibold px-2.5 py-1.5 rounded-lg text-white disabled:opacity-40" style={{ background: "#D6248A" }}>
            {roleLabelText}を担当する
          </button>
        </div>
      </div>
    );
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
        <h2 style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 20, fontWeight: 700 }}>{showAll ? "タスク管理" : sectionTitle}</h2>
        {showAll && (
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold" style={{ color: "#5F5E5A" }}>編集者ごとの進行状況</span>
            <select value={editorFilter} onChange={e => setEditorFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 200 }}>
              <option value="">編集者を選択</option>
              {editors.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </div>
        )}
      </div>

      {(showAll || ["cut", "draft", "check", "clientcheck", "post"].includes(section)) && (
        <div className="flex items-center gap-2 mb-4 flex-wrap">
          <span className="text-xs font-semibold" style={{ color: "#5F5E5A" }}>①〜④の絞り込み：</span>
          <select value={taskStaffFilter} onChange={e => setTaskStaffFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 160 }}>
            <option value="">スタッフ（全員）</option>
            {users.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
          <select value={taskClientFilter} onChange={e => setTaskClientFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 180 }}>
            <option value="">クライアント（全て）</option>
            {pickableClients.map(c => <option key={c.id} value={c.id}>{c.companyName}</option>)}
          </select>
          {(taskStaffFilter || taskClientFilter) && (
            <button onClick={() => { setTaskStaffFilter(""); setTaskClientFilter(""); }} className="text-xs font-semibold" style={{ color: "#A32D2D" }}>絞り込みを解除</button>
          )}
        </div>
      )}

      {section === "editors" && (
        <div className="space-y-4">
          {editors.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>編集者が登録されていません。</p>}
          {editors.map(ed => {
            const cases = reels.filter(r => r.completedStages < 5 && (r.cutEditorId === ed.id || r.draftAssigneeId === ed.id || r.editorSecondaryId === ed.id));
            return (
              <div key={ed.id} className="rounded-2xl p-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
                <div className="flex items-center justify-between mb-2">
                  <p className="text-sm font-bold flex items-center gap-1.5"><Scissors size={15} color="#0E90B8" /> {ed.name}さん</p>
                  <Badge tone="gray">{cases.length}件</Badge>
                </div>
                {cases.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>現在担当している案件はありません。</p>}
                <div className="grid md:grid-cols-2 gap-2">
                  {cases.map(r => {
                    const c = clients.find(x => x.id === r.clientId);
                    const myRoles = [
                      { key: "cutEditorId", doneKey: "cutDone", label: "①カット" },
                      { key: "draftAssigneeId", doneKey: "draftDone", label: "②初稿" },
                    ].filter(f => r[f.key] === ed.id);
                    if (r.editorSecondaryId === ed.id) myRoles.push({ key: "editorSecondaryId", doneKey: null, label: "③チェック" });
                    return (
                      <button key={r.id} onClick={() => onGoReelDetail(r.clientId, r.id)} className="w-full text-left text-xs p-2.5 rounded-lg hover:bg-black/5" style={{ background: "#FAF8F3" }}>
                        <p className="font-semibold">{c?.companyName} ・ {r.theme || "テーマ未設定"}</p>
                        <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                          {myRoles.map(f => {
                            const done = f.doneKey ? !!r[f.doneKey] : !!r.checkSubmitted;
                            return <Badge key={f.key} tone={done ? "teal" : "amber"}>{f.label}：{done ? "完了" : "編集中"}</Badge>;
                          })}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}


      {showAll && editorFilter && (
        <div className="rounded-2xl p-4 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
          <div className="flex items-center justify-between mb-3">
            <p className="text-sm font-bold flex items-center gap-1.5"><Scissors size={15} color="#0E90B8" /> {selectedEditor?.name}さんが進めている案件</p>
            <Badge tone="gray">{editorCases.length}件</Badge>
          </div>
          {editorCases.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>現在担当している案件はありません。</p>}
          <div className="grid md:grid-cols-2 gap-2">
            {editorCases.map(r => {
              const c = clients.find(x => x.id === r.clientId);
              const roleNames = [];
              if (r.cutEditorId === editorFilter) roleNames.push("①カット");
              if (r.draftAssigneeId === editorFilter) roleNames.push("②初稿");
              if (r.editorSecondaryId === editorFilter) roleNames.push("③チェック");
              const role = roleNames.join("＋");
              return (
                <button key={r.id} onClick={() => onGoReelDetail(r.clientId, r.id)} className="w-full text-left text-xs p-2.5 rounded-lg hover:bg-black/5" style={{ background: "#FAF8F3" }}>
                  <p className="font-semibold">{c?.companyName} ・ {r.theme || "テーマ未設定"}</p>
                  <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                    <Badge tone="teal">{role}</Badge>
                    <span style={{ color: "#8B897F" }}>{monthLabel(r.yearMonth)} ・ 現在: {STAGES[r.completedStages]?.label}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className={showAll ? "grid md:grid-cols-2 gap-3 mb-3" : ""}>
        {(showAll || section === "setup") && (
        <TaskCard title="初期設定未完了一覧" icon={CircleCheck} tone="#6B3FA0" count={setupClients.length}>
          {setupClients.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>初期設定タスクはすべて完了しています。</p>}
          {setupClients.map(({ client, pending }) => (
            <button key={client.id} onClick={() => onGoClient && onGoClient(client.id)} className="w-full text-left text-xs p-2.5 rounded-lg hover:bg-black/5" style={{ background: "#FAF8F3" }}>
              <p className="font-semibold">{client.companyName}</p>
              <div className="flex flex-wrap gap-1 mt-1">
                {pending.map(f => <Badge key={f.key} tone="amber">{f.label}</Badge>)}
              </div>
            </button>
          ))}
        </TaskCard>
        )}

        {(showAll || section === "shoot") && (
        <TaskCard title="撮影待ち" icon={Camera} tone="#854F0B" count={shootItems.length}>
          {shootItems.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>撮影待ちの動画はありません。</p>}
          {shootItems.map(r => {
            const c = clients.find(x => x.id === r.clientId);
            const shooter = users.find(u => u.id === r.assignedStaffId);
            return (
              <button key={r.id} onClick={() => onGoReelDetail(r.clientId, r.id)} className="w-full text-left text-xs p-2.5 rounded-lg hover:bg-black/5" style={{ background: "#FAF8F3" }}>
                <p className="font-semibold">{c?.companyName} ・ {r.theme || "テーマ未設定"}</p>
                <p style={{ color: "#8B897F" }}>{monthLabel(r.yearMonth)}{shooter ? ` ・ 担当: ${shooter.name}` : " ・ 担当者未割り当て"}</p>
                <p className="mt-0.5" style={{ color: "#A9A79C", fontSize: 10 }}>{roleSummary(r)}</p>
              </button>
            );
          })}
        </TaskCard>
        )}
      </div>

      <div className={showAll ? "grid md:grid-cols-2 xl:grid-cols-4 gap-3" : ""}>
        {(showAll || section === "edit_instructions") && (
        <TaskCard title="編集指示待ち" icon={MessageSquare} tone="#854F0B" count={editInstructionsWaitList.length}>
          {editInstructionsWaitList.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>編集指示待ちの動画はありません。</p>}
          {editInstructionsWaitList.map(r => {
            const c = clients.find(x => x.id === r.clientId);
            return (
              <button key={r.id} onClick={() => onGoReelDetail(r.clientId, r.id)} className="w-full text-left text-xs p-2.5 rounded-lg hover:bg-black/5" style={{ background: "#FAF8F3" }}>
                <p className="font-semibold">{c?.companyName} ・ {r.theme || "テーマ未設定"}</p>
                <div className="flex items-center gap-1.5 my-0.5 flex-wrap"><DeadlineBadges reel={r} /></div>
                <p style={{ color: "#8B897F" }}>撮影は完了・編集指示の入力待ちです</p>
              </button>
            );
          })}
        </TaskCard>
        )}

        {(showAll || section === "cut") && (
        <TaskCard title="①カット待ち" icon={Scissors} tone="#0E90B8" count={cutWaitList.length}>
          {simpleList(cutWaitList, r => `担当：${users.find(u => u.id === r.cutEditorId)?.name || (r.cutEditorId === AI_STAFF_ID ? "AI社員" : "未割当")}`)}
        </TaskCard>
        )}

        {(showAll || section === "draft") && (
        <TaskCard title="②初稿待ち" icon={MessageCircle} tone="#0E90B8" count={draftWaitList.length}>
          {simpleList(draftWaitList, r => `担当：${users.find(u => u.id === r.draftAssigneeId)?.name || (r.draftAssigneeId === AI_STAFF_ID ? "AI社員" : "未割当")}`)}
        </TaskCard>
        )}

        {section === "cutincomplete" && (
        <TaskCard title="①カット未完成一覧" icon={Scissors} tone="#0E90B8" count={cutIncompleteList.length}>
          {cutIncompleteList.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>カットが未完成の動画はありません。</p>}
          {cutIncompleteList.length > 0 && (
            <>
              <p className="inline-block text-xs font-bold mb-2 px-2.5 py-1 rounded-lg" style={{ color: "#96185E", background: "#FBE4F1" }}>編集者が担当（{editorCutIncompleteList.length}件）</p>
              <div className="space-y-2 mb-3">
                {editorCutIncompleteList.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>該当する動画はありません。</p>}
                {editorCutIncompleteList.map(r => renderDraftIncompleteItem(r))}
              </div>
              <p className="inline-block text-xs font-bold mb-2 px-2.5 py-1 rounded-lg" style={{ color: "#6B3FA0", background: "#F1E9FB" }}>AI社員が担当（{aiCutIncompleteList.length}件）</p>
              <div className="space-y-2">
                {aiCutIncompleteList.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>該当する動画はありません。</p>}
                {aiCutIncompleteList.map(r => renderDraftIncompleteItem(r))}
              </div>
            </>
          )}
        </TaskCard>
        )}

        {section === "draftincomplete" && (
        <TaskCard title="初稿未完成一覧（カット済み）" icon={MessageCircle} tone="#0E90B8" count={draftIncompleteList.length}>
          {draftIncompleteList.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>初稿が未完成の動画はありません。</p>}
          {draftIncompleteList.length > 0 && (
            <>
              <p className="inline-block text-xs font-bold mb-2 px-2.5 py-1 rounded-lg" style={{ color: "#96185E", background: "#FBE4F1" }}>編集者が担当（{editorDraftIncompleteList.length}件）</p>
              <div className="space-y-2 mb-3">
                {editorDraftIncompleteList.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>該当する動画はありません。</p>}
                {editorDraftIncompleteList.map(r => renderDraftIncompleteItem(r))}
              </div>
              <p className="inline-block text-xs font-bold mb-2 px-2.5 py-1 rounded-lg" style={{ color: "#6B3FA0", background: "#F1E9FB" }}>AI社員が担当（{aiDraftIncompleteList.length}件）</p>
              <div className="space-y-2">
                {aiDraftIncompleteList.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>該当する動画はありません。</p>}
                {aiDraftIncompleteList.map(r => renderDraftIncompleteItem(r))}
              </div>
            </>
          )}
        </TaskCard>
        )}

        {section === "editing" && (
        <TaskCard title="編集中一覧" icon={Pencil} tone="#0E90B8" count={editingList.length}>
          {simpleList(editingList, r => `担当：${users.find(u => u.id === r.draftAssigneeId)?.name || (r.draftAssigneeId === AI_STAFF_ID ? "AI社員" : "未割当")}　｜　${reelCheckCategoryLabel(r)}`)}
        </TaskCard>
        )}

        {(showAll || section === "check") && (
        <TaskCard title="③チェック待ち" icon={ClipboardList} tone="#0E90B8" count={checkWaitList.length}>
          {simpleList(checkWaitList, r => `担当：${users.find(u => u.id === r.editorSecondaryId)?.name || "未割当"}`)}
        </TaskCard>
        )}

        {section === "needcheck" && (
        <TaskCard title="要チェック一覧" icon={ClipboardList} tone="#0E90B8" count={checkUnassignedList.length}>
          {checkUnassignedList.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>チェック担当者の指定が必要な動画はありません。</p>}
          {checkUnassignedList.map(r => {
            const c = clients.find(x => x.id === r.clientId);
            const choice = getTaskCheckerChoice(r.id);
            const names = `①カット：${users.find(u => u.id === r.cutEditorId)?.name || (r.cutEditorId === AI_STAFF_ID ? "AI社員" : "未割当")} ・ ②初稿：${users.find(u => u.id === r.draftAssigneeId)?.name || (r.draftAssigneeId === AI_STAFF_ID ? "AI社員" : "未割当")} ・ ${reelCheckCategoryLabel(r)}`;
            return (
              <div key={r.id} className="rounded-lg p-2.5" style={{ background: "#FAF8F3" }}>
                <button onClick={() => onGoReelDetail(r.clientId, r.id)} className="w-full text-left">
                  <p className="font-semibold text-xs">{c?.companyName} ・ {r.theme || "テーマ未設定"}</p>
                  <div className="flex items-center gap-1.5 my-0.5 flex-wrap"><DeadlineBadges reel={r} /></div>
                  <p className="text-xs truncate" style={{ color: "#8B897F" }}>{names}</p>
                </button>
                <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                  <span className="text-[11px] font-semibold shrink-0" style={{ color: "#5F5E5A" }}>③チェック担当を指定：</span>
                  <select value={choice.editorId} onChange={e => setTaskCheckerChoiceField(r.id, { editorId: e.target.value })} className={inputCls} style={{ ...inputStyle, width: 130, fontSize: 11, padding: "5px 8px" }}>
                    <option value="">ディレクターを選択</option>
                    {directors.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                  <TextInput type="date" value={choice.startDate} onChange={e => setTaskCheckerChoiceField(r.id, { startDate: e.target.value })} title="開始日（カレンダーに反映されます）" style={{ width: 115, fontSize: 11, padding: "5px 8px" }} />
                  <span className="text-xs shrink-0" style={{ color: "#8B897F" }}>〜</span>
                  <TextInput type="date" value={choice.endDate} onChange={e => setTaskCheckerChoiceField(r.id, { endDate: e.target.value })} title="終了日（省略時は開始日と同じ）" style={{ width: 115, fontSize: 11, padding: "5px 8px" }} />
                  <TextInput type="time" step={600} value={choice.startTime} onChange={e => setTaskCheckerChoiceField(r.id, { startTime: e.target.value })} title="開始時刻（任意）" style={{ width: 90, fontSize: 11, padding: "5px 8px" }} />
                  <span className="text-xs shrink-0" style={{ color: "#8B897F" }}>〜</span>
                  <TextInput type="time" step={600} value={choice.endTime} onChange={e => setTaskCheckerChoiceField(r.id, { endTime: e.target.value })} title="終了時刻（任意）" style={{ width: 90, fontSize: 11, padding: "5px 8px" }} />
                  <VoiceScheduleButton onResult={(fields) => setTaskCheckerChoiceField(r.id, fields)} />
                  <button onClick={() => confirmTaskChecker(r.id)} disabled={!choice.editorId} className="text-[11px] font-semibold px-2.5 py-1.5 rounded-lg text-white disabled:opacity-40" style={{ background: "#D6248A" }}>
                    ③チェックを担当する
                  </button>
                </div>
              </div>
            );
          })}
        </TaskCard>
        )}

        {section === "checking" && (
        <TaskCard title="チェック中一覧" icon={Loader2} tone="#0E90B8" count={checkingList.length}>
          {simpleList(checkingList, r => `担当：${users.find(u => u.id === r.editorSecondaryId)?.name || "未割当"}　｜　${reelCheckCategoryLabel(r)}`)}
        </TaskCard>
        )}

        {(showAll || section === "clientcheck") && (
        <TaskCard title="クライアントの確認待ち" icon={Eye} tone="#0E6B57" count={clientCheckWaitList.length}>
          {clientCheckWaitList.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>クライアントの確認待ちの動画はありません。</p>}
          {clientCheckWaitList.map(r => {
            const c = clients.find(x => x.id === r.clientId);
            const pending = isPendingConfirm(r.id, "clientConfirm");
            return (
              <div key={r.id} className="rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2 flex-wrap" style={{ background: "#FAF8F3" }}>
                <button onClick={() => onGoReelDetail(r.clientId, r.id)} className="text-left flex items-center gap-1.5 min-w-0 flex-1">
                  <span className="min-w-0">
                    <span className="block truncate" style={{ fontSize: 9, color: "#A9A79C" }}>{c?.companyName}</span>
                    <span className="block font-semibold text-xs truncate">{r.theme || "テーマ未設定"}</span>
                  </span>
                  {r.finalVideoUrl && (
                    <a href={r.finalVideoUrl} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()} className="inline-flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded shrink-0" style={{ background: "#F1E9FB", color: "#6B3FA0" }}>
                      <Link2 size={10} /> 完成動画
                    </a>
                  )}
                </button>
                <button
                  onClick={() => handleDoubleTap(r.id, "clientConfirm", () => confirmClientCheck(r))}
                  className="text-[11px] font-semibold px-2.5 py-1 rounded-lg text-white flex items-center gap-1 shrink-0"
                  style={{ background: pending ? "#A32D2D" : "#0E6B57" }}
                >
                  <CircleCheck size={11} /> {pending ? "もう一度押して確定" : "確認完了"}
                </button>
              </div>
            );
          })}
        </TaskCard>
        )}

        {(showAll || section === "post") && (
        <TaskCard title="④投稿待ち" icon={Send} tone="#D6248A" count={postWaitList.length}>
          {postWaitList.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>投稿待ちの動画はありません。</p>}
          {postWaitList.map(r => {
            const c = clients.find(x => x.id === r.clientId);
            const updateReelField = (patch) => setReels(prev => prev.map(x => x.id === r.id ? { ...x, ...patch } : x));
            const pendingScheduled = isPendingConfirm(r.id, "postScheduled");
            const pendingPosted = isPendingConfirm(r.id, "posted");
            return (
              <div key={r.id} className="rounded-lg px-2.5 py-1.5" style={{ background: "#FAF8F3" }}>
                <button onClick={() => onGoReelDetail(r.clientId, r.id)} className="w-full text-left flex items-center gap-1.5 flex-wrap">
                  <span className="min-w-0">
                    <span className="block truncate" style={{ fontSize: 9, color: "#A9A79C" }}>{c?.companyName}</span>
                    <span className="block font-semibold text-xs">{r.theme || "テーマ未設定"}</span>
                  </span>
                  <span style={{ color: "#A9A79C", fontSize: 10 }}>{roleSummary(r)}</span>
                </button>
                <div className="flex items-center gap-1.5 flex-wrap mt-1">
                  <select value={r.postAssigneeId || ""} onChange={e => updateReelField({ postAssigneeId: e.target.value })} className={inputCls} style={{ ...inputStyle, width: 110, fontSize: 10, padding: "3px 6px" }}>
                    <option value="">投稿担当未割当</option>
                    {snsStaff.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                  {r.finalVideoUrl && (
                    <a href={r.finalVideoUrl} target="_blank" rel="noreferrer" className="text-[10px] font-semibold px-1.5 py-0.5 rounded flex items-center gap-0.5" style={{ background: "#F1E9FB", color: "#6B3FA0" }}>
                      <Link2 size={10} /> 完成動画
                    </a>
                  )}
                  <button onClick={() => copyCaption(r)} className="text-[10px] font-semibold px-1.5 py-0.5 rounded text-white flex items-center gap-0.5" style={{ background: copiedId === r.id ? "#0E90B8" : "#16171B" }}>
                    {copiedId === r.id ? <CircleCheck size={10} /> : <Copy size={10} />} {copiedId === r.id ? "コピーしました" : "キャプションをコピー"}
                  </button>
                  <button
                    onClick={() => handleDoubleTap(r.id, "postScheduled", () => updateReelField({ postScheduled: true, postScheduledAt: new Date().toISOString() }))}
                    disabled={!r.postAssigneeId}
                    title={!r.postAssigneeId ? "④投稿担当を選択してください" : ""}
                    className="text-[10px] font-semibold px-1.5 py-0.5 rounded text-white flex items-center gap-0.5 disabled:opacity-40"
                    style={{ background: r.postScheduled ? "#6B3FA0" : pendingScheduled ? "#A32D2D" : "#F6934B" }}
                  >
                    <CircleCheck size={10} /> {r.postScheduled ? "投稿予約済み" : pendingScheduled ? "もう一度押して確定" : "投稿予約完了"}
                  </button>
                  <button
                    onClick={() => handleDoubleTap(r.id, "posted", () => updateReelField({ postedDate: r.postedDate || new Date().toISOString().slice(0, 10), completedStages: 5 }))}
                    disabled={!r.postAssigneeId}
                    title={!r.postAssigneeId ? "④投稿担当を選択してから投稿完了にできます" : ""}
                    className="text-[10px] font-semibold px-1.5 py-0.5 rounded text-white flex items-center gap-0.5 disabled:opacity-40"
                    style={{ background: pendingPosted ? "#A32D2D" : "#0E90B8" }}
                  >
                    <CircleCheck size={10} /> {pendingPosted ? "もう一度押して確定" : "投稿済み"}
                  </button>
                  <button type="button" onClick={() => togglePostUrlExpanded(r.id)} className="flex items-center gap-0.5 text-[10px] font-semibold px-1 py-0.5 rounded" style={{ color: "#5F5E5A" }}>
                    <Link2 size={10} /> 投稿URL <ChevronRight size={11} color="#5F5E5A" style={{ transform: expandedPostUrlIds.has(r.id) ? "rotate(90deg)" : "none", transition: "transform .15s" }} />
                  </button>
                </div>
                {expandedPostUrlIds.has(r.id) && (
                  <div className="mt-1 pt-1 space-y-1" style={{ borderTop: "1px dashed #DEDACD" }}>
                    <Field label="投稿日">
                      <TextInput type="date" value={r.postedDate || ""} onChange={e => updateReelField({ postedDate: e.target.value })} />
                    </Field>
                    <Field label="Instagram投稿URL"><TextInput value={r.instagramUrl || ""} onChange={e => updateReelField({ instagramUrl: e.target.value })} placeholder="https://instagram.com/..." /></Field>
                    <Field label="TikTok投稿URL"><TextInput value={r.tiktokUrl || ""} onChange={e => updateReelField({ tiktokUrl: e.target.value })} placeholder="https://tiktok.com/..." /></Field>
                    <Field label="YouTube投稿URL"><TextInput value={r.youtubeUrl || ""} onChange={e => updateReelField({ youtubeUrl: e.target.value })} placeholder="https://youtube.com/..." /></Field>
                  </div>
                )}
              </div>
            );
          })}
        </TaskCard>
        )}

        {(showAll || section === "posted") && (
        <TaskCard title="投稿完了一覧（直近1ヶ月）" icon={CircleCheck} tone="#0E90B8" count={recentPostedList.length}>
          {simpleList(recentPostedList, r => `投稿日 ${r.postedDate}`)}
        </TaskCard>
        )}
      </div>
    </div>
  );
}


function AnalyticsPage({ clients, reels, users }) {
  const [clientId, setClientId] = useState(clients[0]?.id || "");
  const posted = reels.filter(r => r.clientId === clientId && r.completedStages >= 5);
  const months = [...new Set(posted.map(r => r.yearMonth))].sort().reverse();
  const client = clients.find(c => c.id === clientId);
  const [reportState, setReportState] = useState({});
  const [imagesByMonth, setImagesByMonth] = useState({});

  const addImages = async (m, fileList) => {
    const files = Array.from(fileList || []).filter(f => f.type.startsWith("image/"));
    const readOne = (file) => new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result || "";
        const base64 = String(result).split(",")[1] || "";
        resolve({ name: file.name, mediaType: file.type, data: base64, previewUrl: result });
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const newImages = await Promise.all(files.map(readOne));
    setImagesByMonth(prev => ({ ...prev, [m]: [...(prev[m] || []), ...newImages] }));
  };
  const removeImage = (m, idx) => {
    setImagesByMonth(prev => ({ ...prev, [m]: (prev[m] || []).filter((_, i) => i !== idx) }));
  };

  const genReport = async (m, rows) => {
    setReportState(prev => ({ ...prev, [m]: { loading: true, error: "", text: prev[m]?.text || "" } }));
    try {
      const text = await callApi("/api/report", {
        clientName: client?.companyName,
        monthLabel: monthLabel(m),
        posts: rows.map(r => ({ theme: r.theme, instagramUrl: r.instagramUrl, tiktokUrl: r.tiktokUrl, youtubeUrl: r.youtubeUrl })),
        images: (imagesByMonth[m] || []).map(img => ({ mediaType: img.mediaType, data: img.data })),
      });
      setReportState(prev => ({ ...prev, [m]: { loading: false, error: "", text } }));
    } catch (e) {
      setReportState(prev => ({ ...prev, [m]: { loading: false, error: "レポート作成に失敗しました：" + (e.message || "不明なエラー"), text: prev[m]?.text || "" } }));
    }
  };

  const printReport = (m) => {
    const el = document.getElementById("printable-report");
    if (el) {
      el.dataset.title = `${client?.companyName || ""} ${monthLabel(m)} 月次レポート`;
      el.dataset.body = reportState[m]?.text || "";
      window.print();
    }
  };

  return (
    <div>
      <h2 style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 20, fontWeight: 700 }} className="mb-4">分析資料</h2>

      <select value={clientId} onChange={e => setClientId(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 220 }}>
        <option value="">クライアントを選択</option>
        {clients.map(c => <option key={c.id} value={c.id}>{c.companyName}</option>)}
      </select>

      {months.map(m => {
        const rows = posted.filter(r => r.yearMonth === m);
        const totalReelViews = (r) => (parseInt(r.instagramViews) || 0) + (parseInt(r.tiktokViews) || 0) + (parseInt(r.youtubeViews) || 0);
        const totalViews = rows.reduce((s, r) => s + totalReelViews(r), 0);
        const avg = rows.length ? Math.round(totalViews / rows.length) : 0;
        const rs = reportState[m] || {};
        return (
          <div key={m} className="rounded-2xl p-5 mt-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
            <p className="font-bold mb-3">{monthLabel(m)} の月次レポート</p>
            <div className="grid grid-cols-3 gap-3 mb-3">
              <div className="rounded-xl p-3" style={{ background: "#FAF8F3" }}><p className="text-xs" style={{ color: "#8B897F" }}>投稿本数</p><p className="text-xl font-bold">{rows.length}</p></div>
              <div className="rounded-xl p-3" style={{ background: "#FAF8F3" }}><p className="text-xs" style={{ color: "#8B897F" }}>合計再生数（IG+TikTok+YouTube）</p><p className="text-xl font-bold">{totalViews.toLocaleString()}</p></div>
              <div className="rounded-xl p-3" style={{ background: "#FAF8F3" }}><p className="text-xs" style={{ color: "#8B897F" }}>平均再生数</p><p className="text-xl font-bold">{avg.toLocaleString()}</p></div>
            </div>
            <div className="space-y-1 mb-3">
              {rows.sort((a, b) => totalReelViews(b) - totalReelViews(a)).map(r => (
                <div key={r.id} className="flex items-center justify-between text-sm px-3 py-2 rounded-lg" style={{ background: "#FAF8F3" }}>
                  <span>{r.theme || "テーマ未設定"}</span>
                  <span style={{ color: "#8B897F" }}>{totalReelViews(r).toLocaleString()} 回</span>
                </div>
              ))}
            </div>

            <div className="rounded-xl p-3" style={{ background: "#FAF8F3" }}>
              <p className="text-xs font-bold mb-2 flex items-center gap-1.5"><Sparkles size={13} color="#D6248A" /> AIによる報告書作成</p>
              <p className="text-[11px] mb-2" style={{ color: "#A9A79C" }}>各動画に登録されたSNS投稿URLに加えて、Instagram・TikTok・公式LINEなどのインサイト画面のスクリーンショットをアップロードすると、AIがそこに表示された数値を読み取ってレポートに反映します。</p>

              <label className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border cursor-pointer" style={{ borderColor: "#DEDACD" }}>
                <ImageIcon size={13} /> インサイトのスクリーンショットを追加
                <input type="file" accept="image/*" multiple className="hidden" onChange={e => { addImages(m, e.target.files); e.target.value = ""; }} />
              </label>

              {(imagesByMonth[m] || []).length > 0 && (
                <div className="flex flex-wrap gap-2 mt-2">
                  {(imagesByMonth[m] || []).map((img, i) => (
                    <div key={i} className="relative">
                      <img src={img.previewUrl} alt={img.name} className="rounded-lg object-cover" style={{ width: 64, height: 64, border: "1px solid #DEDACD" }} />
                      <button onClick={() => removeImage(m, i)} className="absolute -top-1.5 -right-1.5 rounded-full flex items-center justify-center" style={{ width: 18, height: 18, background: "#A32D2D" }}>
                        <X size={11} color="#fff" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex items-center gap-2 flex-wrap mt-2">
                <button onClick={() => genReport(m, rows)} disabled={rs.loading} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white flex items-center gap-1.5 disabled:opacity-50" style={{ background: "#D6248A" }}>
                  {rs.loading ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />} {rs.loading ? "作成中..." : "AIでレポート数値を調べる"}
                </button>
                {rs.text && (
                  <button onClick={() => printReport(m)} className="text-xs font-semibold px-3 py-1.5 rounded-lg border" style={{ borderColor: "#DEDACD" }}>
                    A4 PDFとして出力
                  </button>
                )}
              </div>
              {rs.error && <p className="text-xs mt-1" style={{ color: "#A32D2D" }}>{rs.error}</p>}
              {rs.text && (
                <TextArea rows={8} value={rs.text} onChange={e => setReportState(prev => ({ ...prev, [m]: { ...prev[m], text: e.target.value } }))} className="mt-2" />
              )}
            </div>
          </div>
        );
      })}
      {clientId && months.length === 0 && <div className="text-center py-16 rounded-2xl border border-dashed mt-4" style={{ borderColor: "#DEDACD", color: "#8B897F" }}>投稿済みの動画がまだありません。</div>}

      <PrintableReport />
    </div>
  );
}

// PDF出力用の非表示コンテナ。印刷時（window.print）にのみ表示され、A4サイズで出力されます。
function PrintableReport() {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const handler = () => setTick(t => t + 1);
    window.addEventListener("beforeprint", handler);
    return () => window.removeEventListener("beforeprint", handler);
  }, []);
  const el = typeof document !== "undefined" ? document.getElementById("printable-report") : null;
  const title = el?.dataset?.title || "";
  const body = el?.dataset?.body || "";
  return (
    <PrintPortal>
      <div id="printable-report" data-title={title} data-body={body} className="printable-report-content">
        <h1>{title}</h1>
        <pre>{body}</pre>
      </div>
    </PrintPortal>
  );
}

// ログインしているスタッフ本人の実績・報酬見込みだけを表示するページ（経理管理のスタッフ実績集計と同じロジックを、自分のデータだけに絞って使う）
// 単価は統括管理者が経理管理ページで設定したものをそのまま参照する（ここでは編集不可・閲覧のみ）
function MyPerformancePage({ clients, payRates, reels, setReels, users, currentUser, shootLogs, setShootLogs, directorLogs, setDirectorLogs, editorLogs, setEditorLogs, snsLogs, setSnsLogs, manualProjectLogs, setManualProjectLogs, calendarEvents }) {
  // 対象月の選択肢には、動画制作管理の登録月だけでなく、スケジュールの着手・完了日や手入力ログの日付に基づく月も含める
  const monthOptions = collectPerformanceMonthOptions(reels, calendarEvents, [
    { logs: shootLogs, dateKey: "shootDate" },
    { logs: directorLogs, dateKey: "workDate" },
    { logs: editorLogs, dateKey: "workDate" },
    { logs: snsLogs, dateKey: "workDate" },
    { logs: manualProjectLogs, dateKey: "workDate" },
  ]);
  const [reportMonth, setReportMonth] = useState(monthOptions[0] || currentYearMonth());
  const effectiveMonth = reportMonth || monthOptions[0] || currentYearMonth();

  const rate = payRates.find(p => p.yearMonth === effectiveMonth) || emptyPayRate(effectiveMonth);

  const isDirector = (currentUser.roles || []).includes("director");
  const isEditorRole = (currentUser.roles || []).includes("editor");
  const isShooter = (currentUser.roles || []).includes("shooter");
  const isSns = (currentUser.roles || []).includes("sns");
  const hasAnyCategory = isDirector || isEditorRole || isShooter || isSns;

  // 自分のIDだけに絞って、経理管理と同じ担当区分（ディレクター／動画編集者／撮影担当／SNS運用担当）ごとに集計する。
  // いずれの区分も、①工程の自動集計（動画制作管理から）、②時給×稼働時間の手入力ログ、③動画制作管理に無いその他案件の手入力（案件×単価）、の3種類を合算する
  const myDirectorRow = computeStaffSummaries(reels, clients, users, rate, DIRECTOR_STAGES, currentUser.id, calendarEvents, effectiveMonth).find(s => s.user.id === currentUser.id) || null;
  const myDirectorLog = computeLogSummaries([currentUser], directorLogs, effectiveMonth, currentUser.id, "workDate")[0] || { items: [], total: 0 };
  const myDirectorProject = computeManualProjectSummaries([currentUser], manualProjectLogs, "director", effectiveMonth, currentUser.id)[0] || { items: [], total: 0 };

  const myEditorRow = computeStaffSummaries(reels, clients, users, rate, EDITOR_STAGES, currentUser.id, calendarEvents, effectiveMonth).find(s => s.user.id === currentUser.id) || null;
  const myEditorLog = computeLogSummaries([currentUser], editorLogs, effectiveMonth, currentUser.id, "workDate")[0] || { items: [], total: 0 };
  const myEditorProject = computeManualProjectSummaries([currentUser], manualProjectLogs, "editor", effectiveMonth, currentUser.id)[0] || { items: [], total: 0 };

  const mySnsRow = computeStaffSummaries(reels, clients, users, rate, SNS_STAGES, currentUser.id, calendarEvents, effectiveMonth).find(s => s.user.id === currentUser.id) || null;
  const mySnsLog = computeLogSummaries([currentUser], snsLogs, effectiveMonth, currentUser.id, "workDate")[0] || { items: [], total: 0 };
  const mySnsProject = computeManualProjectSummaries([currentUser], manualProjectLogs, "sns", effectiveMonth, currentUser.id)[0] || { items: [], total: 0 };

  const myShootSummaries = isShooter ? computeShootSummaries(reels, clients, [currentUser], rate, "", shootLogs, effectiveMonth, calendarEvents) : [];
  const myShoot = myShootSummaries[0] || { projectItems: [], projectTotal: 0, logItems: [], logTotal: 0, amount: 0 };
  const myShootProject = computeManualProjectSummaries([currentUser], manualProjectLogs, "shooter", effectiveMonth, currentUser.id)[0] || { items: [], total: 0 };

  const directorTotal = (myDirectorRow?.totalAmount || 0) + myDirectorLog.total + myDirectorProject.total;
  const editorTotal = (myEditorRow?.totalAmount || 0) + myEditorLog.total + myEditorProject.total;
  const snsTotal = (mySnsRow?.totalAmount || 0) + mySnsLog.total + mySnsProject.total;
  const shootTotal = myShoot.amount + myShootProject.total;
  const grandTotal = (isDirector ? directorTotal : 0) + (isEditorRole ? editorTotal : 0) + (isShooter ? shootTotal : 0) + (isSns ? snsTotal : 0);

  // 撮影担当は、経理管理と同じ操作で自分自身の撮影報酬（①案件別報酬・②時給ログ）だけを手動編集できる
  // （表示・編集の対象は常に currentUser 自身のデータのみに限定される）
  const updateMyShootUnitPay = (reelId, value) => {
    setReels(prev => prev.map(r => r.id === reelId ? { ...r, shootUnitPay: value } : r));
  };
  // 動画編集者（①②）は、この案件専用の単価（経理管理・動画制作管理と同じ項目）を自分の実績ページからも編集できる
  // （③チェック・④投稿には案件別単価の項目が無いため、こちらは引き続き表示のみ）
  const updateMyEditUnitPay = (reelId, projectRateKey, value) => {
    if (!projectRateKey) return;
    setReels(prev => prev.map(r => r.id === reelId ? { ...r, [projectRateKey]: value } : r));
  };
  const addMyShootLog = () => {
    setShootLogs(prev => [...prev, { ...emptyShootLog(currentUser.id, effectiveMonth), hourlyRate: rate.shootRate || "" }]);
  };
  const updateMyShootLog = (id, patch) => {
    setShootLogs(prev => prev.map(l => l.id === id ? { ...l, ...patch } : l));
  };
  const deleteMyShootLog = (id) => {
    setShootLogs(prev => prev.filter(l => l.id !== id));
  };

  // 各区分の「時給×稼働時間」手入力ログ。いずれも本人（currentUser）のデータのみ追加・編集・削除できる
  const addMyDirectorLog = () => setDirectorLogs(prev => [...prev, { ...emptyDirectorLog(currentUser.id, effectiveMonth), hourlyRate: rate.directorHourlyRate || "" }]);
  const updateMyDirectorLog = (id, patch) => setDirectorLogs(prev => prev.map(l => l.id === id ? { ...l, ...patch } : l));
  const deleteMyDirectorLog = (id) => setDirectorLogs(prev => prev.filter(l => l.id !== id));

  const addMyEditorLog = () => setEditorLogs(prev => [...prev, emptyEditorLog(currentUser.id, effectiveMonth)]);
  const updateMyEditorLog = (id, patch) => setEditorLogs(prev => prev.map(l => l.id === id ? { ...l, ...patch } : l));
  const deleteMyEditorLog = (id) => setEditorLogs(prev => prev.filter(l => l.id !== id));

  const addMySnsLog = () => setSnsLogs(prev => [...prev, emptySnsLog(currentUser.id, effectiveMonth)]);
  const updateMySnsLog = (id, patch) => setSnsLogs(prev => prev.map(l => l.id === id ? { ...l, ...patch } : l));
  const deleteMySnsLog = (id) => setSnsLogs(prev => prev.filter(l => l.id !== id));

  // 動画制作管理に登録されていない「その他案件」の手入力（案件×単価）。区分ごとに category を指定して登録・編集・削除する（本人分のみ）
  const addMyProjectLog = (category) => setManualProjectLogs(prev => [...prev, emptyManualProjectLog(currentUser.id, category, effectiveMonth)]);
  const updateMyProjectLog = (id, patch) => setManualProjectLogs(prev => prev.map(l => l.id === id ? { ...l, ...patch } : l));
  const deleteMyProjectLog = (id) => setManualProjectLogs(prev => prev.filter(l => l.id !== id));

  // PDF出力：どの区分を印刷するかを body の data 属性に記録してから印刷する（複数の印刷用コンテナのうち対象のものだけを表示するため）
  const printSection = (section) => {
    if (typeof document !== "undefined") document.body.dataset.printSection = section;
    window.print();
  };

  // 工程の内訳（グリッド＋明細一覧）の共通表示。経理管理の各区分カードと同じ見た目にする
  // selfEditableKeys：この一覧の中で、本人が単価を直接編集できる工程キーの一覧（省略時は編集不可・表示のみ）。
  // ③チェック（ディレクター）も、①②（動画編集）と同様に、この案件専用の単価を自分の実績ページから手入力で編集できる
  const renderStageGrid = (stagesArr, row, selfEditableKeys) => (
    <>
      <div className="grid sm:grid-cols-4 gap-1.5 mt-2">
        {stagesArr.map(stage => {
          const d = row?.byStage?.[stage.key];
          if (!d) return null;
          return (
            <div key={stage.key} className="rounded-lg p-2 text-center" style={{ background: "#fff", border: "1px solid #EFEDE4" }}>
              <p className="text-[10px]" style={{ color: "#8B897F" }}>{stage.label}</p>
              <p className="text-sm font-bold">{d.count}本</p>
              {d.hasRate && <p className="text-[10px]" style={{ color: "#8B897F" }}>¥{Math.round(d.amount).toLocaleString()}</p>}
            </div>
          );
        })}
      </div>
      {row && (
        <div className="mt-3 space-y-1">
          {Object.values(row.byStage).flatMap(x => x.items).map((it, i) => (
            <div key={i} className="flex items-center justify-between gap-2 text-xs px-2 py-1.5 rounded-lg" style={{ background: "#fff", border: "1px solid #EFEDE4" }}>
              <span className="truncate">{it.client}／{it.theme}（{it.stageLabel}）</span>
              {it.projectRateKey && (selfEditableKeys || []).includes(it.stageKey) ? (
                <div className="flex items-center gap-1 shrink-0">
                  <span style={{ color: "#8B897F" }}>¥</span>
                  <TextInput type="number" value={it.unitPayRaw} onChange={e => updateMyEditUnitPay(it.reelId, it.projectRateKey, e.target.value)} placeholder={String(Math.round(it.amount))} style={{ width: 90 }} />
                </div>
              ) : (
                <span className="shrink-0 font-semibold" style={{ color: "#8B897F" }}>{it.amount ? `¥${Math.round(it.amount).toLocaleString()}` : "-"}</span>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
  // PDF出力用の明細テーブル（工程の自動集計）
  const renderStageTableForPdf = (row) => {
    const items = row ? Object.values(row.byStage).flatMap(x => x.items) : [];
    if (items.length === 0) return null;
    return (
      <table>
        <thead><tr><th>クライアント</th><th>案件</th><th>工程</th><th>金額</th></tr></thead>
        <tbody>
          {items.map((it, i) => (
            <tr key={i}><td>{it.client}</td><td>{it.theme}</td><td>{it.stageLabel}</td><td>{it.amount ? `¥${Math.round(it.amount).toLocaleString()}` : "-"}</td></tr>
          ))}
        </tbody>
      </table>
    );
  };

  return (
    <div>
      <div className="flex items-center gap-2 mb-4">
        <Wallet size={20} />
        <h2 style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 20, fontWeight: 700 }}>自分の実績</h2>
      </div>
      <p className="text-xs mb-4" style={{ color: "#8B897F" }}>あなた（{currentUser.name}さん）が選択した月に担当した工程の実績と、支払い見込み金額を、経理管理と同じ区分（ディレクター／動画編集者／撮影担当／SNS運用担当）ごとに確認できます。他のスタッフの実績はここには表示されません。単価は統括管理者が設定します。</p>

      <div className="rounded-2xl p-5 mb-4" style={{ background: "#16171B" }}>
        <div className="flex items-center justify-between flex-wrap gap-2 mb-2">
          <p className="text-xs font-semibold" style={{ color: "#C7C4B6" }}>{monthLabel(effectiveMonth)}の支払い見込み合計</p>
          <div className="flex items-center gap-2">
            <select value={effectiveMonth} onChange={e => setReportMonth(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 140 }}>
              {monthOptions.length === 0 && <option value={effectiveMonth}>{monthLabel(effectiveMonth)}</option>}
              {monthOptions.map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}
            </select>
            {hasAnyCategory && (
              <button onClick={() => printSection("mine-all")} className="text-xs font-semibold px-3 py-1.5 rounded-lg flex items-center gap-1.5" style={{ background: "#fff", color: "#16171B" }}>
                <FileText size={13} /> 全体まとめをPDFで出力
              </button>
            )}
          </div>
        </div>
        <div className="grid sm:grid-cols-2 md:grid-cols-4 gap-3">
          <div>
            <p className="text-[11px]" style={{ color: "#8B897F" }}>合計</p>
            <p className="text-2xl font-bold" style={{ color: "#fff", fontFamily: "'Space Grotesk', sans-serif" }}>¥{Math.round(grandTotal).toLocaleString()}</p>
          </div>
          {isDirector && (
            <div>
              <p className="text-[11px]" style={{ color: "#8B897F" }}>ディレクター</p>
              <p className="text-lg font-bold" style={{ color: "#9C8CF0" }}>¥{Math.round(directorTotal).toLocaleString()}</p>
            </div>
          )}
          {isEditorRole && (
            <div>
              <p className="text-[11px]" style={{ color: "#8B897F" }}>動画編集者</p>
              <p className="text-lg font-bold" style={{ color: "#5BC0D8" }}>¥{Math.round(editorTotal).toLocaleString()}</p>
            </div>
          )}
          {isShooter && (
            <div>
              <p className="text-[11px]" style={{ color: "#8B897F" }}>撮影担当</p>
              <p className="text-lg font-bold" style={{ color: "#E8B34F" }}>¥{Math.round(shootTotal).toLocaleString()}</p>
            </div>
          )}
          {isSns && (
            <div>
              <p className="text-[11px]" style={{ color: "#8B897F" }}>SNS運用担当</p>
              <p className="text-lg font-bold" style={{ color: "#F080B0" }}>¥{Math.round(snsTotal).toLocaleString()}</p>
            </div>
          )}
        </div>
        {!hasAnyCategory && <p className="text-xs mt-2" style={{ color: "#C7C4B6" }}>実績が計上される役割（ディレクター・動画編集者・撮影担当・SNS運用担当）が設定されていません。</p>}
      </div>

      <div className="rounded-2xl p-3 mb-4" style={{ background: "#FAF8F3", border: "1px solid #EFEDE4" }}>
        <p className="text-[11px] font-semibold mb-1.5" style={{ color: "#8B897F" }}>{monthLabel(effectiveMonth)}の単価（統括管理者が設定）</p>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px]" style={{ color: "#59564B" }}>
          {isEditorRole && <span>①カット：¥{(parseFloat(rate.cutRate) || 0).toLocaleString()}／件</span>}
          {isEditorRole && <span>②初稿：¥{(parseFloat(rate.draftRate) || 0).toLocaleString()}／件</span>}
          {isDirector && <span>③チェック（定型）：¥{(parseFloat(rate.checkRate) || 0).toLocaleString()}／件</span>}
          {isDirector && <span>③チェック（Aクリエイティブ）：¥{(parseFloat(rate.checkRateA) || 0).toLocaleString()}／件</span>}
          {isDirector && <span>③チェック（Bクリエイティブ）：¥{(parseFloat(rate.checkRateB) || 0).toLocaleString()}／件</span>}
          {isDirector && <span>③チェック（Cクリエイティブ）：¥{(parseFloat(rate.checkRateC) || 0).toLocaleString()}／件</span>}
          {isDirector && <span>③チェック（ショートドラマ）：¥{(parseFloat(rate.checkRateShortDrama) || 0).toLocaleString()}／件</span>}
          {isDirector && <span>ディレクター手入力時給：¥{(parseFloat(rate.directorHourlyRate) || 0).toLocaleString()}／時間</span>}
          {isShooter && <span>撮影（時給）：¥{(parseFloat(rate.shootRate) || 0).toLocaleString()}／時間</span>}
          {isShooter && <span>撮影（1件あたり）：¥{(parseFloat(rate.shootProjectRate) || 0).toLocaleString()}／件</span>}
          {isSns && <span>④投稿：¥{(parseFloat(rate.postRate) || 0).toLocaleString()}／件</span>}
        </div>
      </div>

      {isDirector && (
        <div className="rounded-2xl p-5 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
          <p className="font-bold mb-1 flex items-center gap-1.5"><UserCog size={16} color="#5B5FC7" /> ディレクター実績</p>
          <p className="text-[11px] mb-3" style={{ color: "#A9A79C" }}>③チェックの自動集計（下の一覧に表示される金額は、この案件専用の単価としてあなた自身で直接編集できます。未入力の場合は統括管理者が設定した月の単価が適用されます）に加えて、動画制作管理に登録の無いその他案件（案件×単価）と、日付・時給×稼働時間・内訳の手入力実績を、あなた自身で登録・編集できます。</p>
          <div className="rounded-xl p-3 mb-2" style={{ background: "#FAF8F3" }}>
            <div className="flex items-center justify-between flex-wrap gap-2">
              <p className="text-sm font-semibold">{monthLabel(effectiveMonth)}の実績</p>
              {directorTotal > 0 && <Badge tone="teal">支払い見込み ¥{Math.round(directorTotal).toLocaleString()}</Badge>}
            </div>
            {!myDirectorRow && myDirectorLog.items.length === 0 && myDirectorProject.items.length === 0 && <p className="text-xs mt-1" style={{ color: "#8B897F" }}>{monthLabel(effectiveMonth)}の実績はまだありません。</p>}
            {renderStageGrid(DIRECTOR_STAGES, myDirectorRow, ["check"])}
          </div>
          <ManualProjectLogEditor
            items={myDirectorProject.items} total={myDirectorProject.total} editable
            onAdd={() => addMyProjectLog("director")}
            onUpdate={updateMyProjectLog}
            onDelete={deleteMyProjectLog}
          />
          <HourlyLogEditor
            items={myDirectorLog.items} total={myDirectorLog.total} editable
            onAdd={addMyDirectorLog}
            onUpdate={updateMyDirectorLog}
            onDelete={deleteMyDirectorLog}
          />
          {(myDirectorRow || myDirectorLog.items.length > 0 || myDirectorProject.items.length > 0) && (
            <div className="flex justify-end mt-2">
              <button onClick={() => printSection("mine-director")} className="text-xs font-semibold px-3 py-1.5 rounded-lg border flex items-center gap-1.5" style={{ borderColor: "#DEDACD" }}>
                <FileText size={13} /> ディレクター実績をA4 PDFで出力
              </button>
            </div>
          )}
        </div>
      )}

      {isEditorRole && (
        <div className="rounded-2xl p-5 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
          <p className="font-bold mb-1 flex items-center gap-1.5"><Scissors size={16} color="#0E90B8" /> 動画編集者実績</p>
          <p className="text-[11px] mb-3" style={{ color: "#A9A79C" }}>①②の各工程を1件完了するごとに、単価がそのまま加算されます（③チェックの実績はディレクターの項目に計上されます）。下の一覧に表示される金額は、この案件専用の単価としてあなた自身で直接編集できます（経理管理・動画制作管理にも反映されます。未入力の場合は統括管理者が設定した月の単価が適用されます）。加えて、動画制作管理に登録の無いその他案件（案件×単価）と、日付・時給×稼働時間・内訳の手入力実績を、あなた自身で登録・編集できます。</p>
          {!myEditorRow && myEditorLog.items.length === 0 && myEditorProject.items.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>{monthLabel(effectiveMonth)}の実績はまだありません。</p>}
          <div className="rounded-xl p-3 mb-2" style={{ background: "#FAF8F3" }}>
            <div className="flex items-center justify-between flex-wrap gap-2">
              <p className="text-sm font-semibold">{monthLabel(effectiveMonth)}の実績</p>
              {editorTotal > 0 && <Badge tone="teal">支払い見込み ¥{Math.round(editorTotal).toLocaleString()}</Badge>}
            </div>
            {renderStageGrid(EDITOR_STAGES, myEditorRow, ["cut", "draft"])}
          </div>
          <ManualProjectLogEditor
            items={myEditorProject.items} total={myEditorProject.total} editable
            onAdd={() => addMyProjectLog("editor")}
            onUpdate={updateMyProjectLog}
            onDelete={deleteMyProjectLog}
          />
          <HourlyLogEditor
            items={myEditorLog.items} total={myEditorLog.total} editable
            onAdd={addMyEditorLog}
            onUpdate={updateMyEditorLog}
            onDelete={deleteMyEditorLog}
          />
          {(myEditorRow || myEditorLog.items.length > 0 || myEditorProject.items.length > 0) && (
            <div className="flex justify-end mt-3">
              <button onClick={() => printSection("mine-editor")} className="text-xs font-semibold px-3 py-1.5 rounded-lg border flex items-center gap-1.5" style={{ borderColor: "#DEDACD" }}>
                <FileText size={13} /> 動画編集者実績をA4 PDFで出力
              </button>
            </div>
          )}
        </div>
      )}

      {isShooter && (
        <div className="rounded-2xl p-5 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
          <p className="font-bold mb-1 flex items-center gap-1.5"><Camera size={16} color="#854F0B" /> 撮影実績（手動編集可）</p>
          <p className="text-[11px] mb-3" style={{ color: "#A9A79C" }}>①案件別の報酬、②撮影日別の時給×稼働時間、③動画制作管理に登録の無いその他案件（案件×単価）の3種類で、あなた自身の撮影報酬を経理管理と同じ操作で入力・編集できます（他のスタッフのデータは編集できません）。案件別報酬・時給の単価はここでは変更できません（統括管理者が経理管理ページで設定します）。</p>

          <div className="flex items-center justify-between flex-wrap gap-2 rounded-lg p-2 mb-3" style={{ background: "#FAF8F3", border: "1px solid #EFEDE4" }}>
            <p className="text-xs font-semibold">{monthLabel(effectiveMonth)}の撮影報酬 合計</p>
            {shootTotal > 0 && <Badge tone="teal">支払い見込み ¥{Math.round(shootTotal).toLocaleString()}</Badge>}
          </div>

          <p className="text-[11px] font-semibold mb-1" style={{ color: "#8B897F" }}>①案件別報酬（小計 ¥{Math.round(myShoot.projectTotal).toLocaleString()}）</p>
          {myShoot.projectItems.length === 0 && <p className="text-[11px] mb-2" style={{ color: "#A9A79C" }}>{monthLabel(effectiveMonth)}に撮影完了とした案件はありません。</p>}
          {myShoot.projectItems.length > 0 && (
            <div className="space-y-1 mb-3">
              {myShoot.projectItems.map((it, i) => (
                <div key={i} className="flex items-center justify-between gap-2 text-xs px-2 py-1.5 rounded-lg" style={{ background: "#fff", border: "1px solid #EFEDE4" }}>
                  <span className="truncate">{it.client}／{it.theme}{it.hours ? `（${it.hours}時間）` : ""}</span>
                  <div className="flex items-center gap-1 shrink-0">
                    <span style={{ color: "#8B897F" }}>¥</span>
                    <TextInput type="number" value={it.unitPayRaw} onChange={e => updateMyShootUnitPay(it.reelId, e.target.value)} placeholder={String(Math.round(it.amount))} style={{ width: 90 }} />
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="flex items-center justify-between mb-1">
            <p className="text-[11px] font-semibold" style={{ color: "#8B897F" }}>②撮影日別の時給稼働（小計 ¥{Math.round(myShoot.logTotal).toLocaleString()}）</p>
            <button type="button" onClick={addMyShootLog} className="text-[11px] font-semibold px-2 py-1 rounded-lg border flex items-center gap-1" style={{ borderColor: "#DEDACD" }}>
              <Plus size={12} /> 追加
            </button>
          </div>
          {myShoot.logItems.length === 0 && <p className="text-[11px] mb-2" style={{ color: "#A9A79C" }}>登録された時給ログはありません。</p>}
          {myShoot.logItems.length > 0 && (
            <div className="space-y-1 mb-2">
              {myShoot.logItems.map(l => (
                <div key={l.id} className="flex items-center gap-1.5 text-xs px-2 py-1.5 rounded-lg flex-wrap" style={{ background: "#fff", border: "1px solid #EFEDE4" }}>
                  <TextInput type="date" value={l.shootDate || ""} onChange={e => updateMyShootLog(l.id, { shootDate: e.target.value })} style={{ width: 130 }} />
                  <TextInput type="number" step="0.1" value={l.hours || ""} onChange={e => updateMyShootLog(l.id, { hours: e.target.value })} placeholder="時間" style={{ width: 70 }} />
                  <span style={{ color: "#8B897F" }}>時間 ×¥</span>
                  <TextInput type="number" value={l.hourlyRate || ""} onChange={e => updateMyShootLog(l.id, { hourlyRate: e.target.value })} placeholder="時給" style={{ width: 80 }} />
                  <TextInput value={l.note || ""} onChange={e => updateMyShootLog(l.id, { note: e.target.value })} placeholder="メモ（任意）" style={{ flex: "1 1 220px", minWidth: 220 }} />
                  <span className="font-semibold shrink-0" style={{ color: "#8B897F" }}>¥{Math.round(l.amount).toLocaleString()}</span>
                  <ConfirmButton onConfirm={() => deleteMyShootLog(l.id)} className="ml-auto shrink-0" style={{ color: "#D6248A" }}><Trash2 size={13} /></ConfirmButton>
                </div>
              ))}
            </div>
          )}
          <ManualProjectLogEditor
            items={myShootProject.items} total={myShootProject.total} editable
            onAdd={() => addMyProjectLog("shooter")}
            onUpdate={updateMyProjectLog}
            onDelete={deleteMyProjectLog}
          />
          {(myShoot.projectItems.length > 0 || myShoot.logItems.length > 0 || myShootProject.items.length > 0) && (
            <div className="flex justify-end mt-3">
              <button onClick={() => printSection("mine-shoot")} className="text-xs font-semibold px-3 py-1.5 rounded-lg border flex items-center gap-1.5" style={{ borderColor: "#DEDACD" }}>
                <FileText size={13} /> 撮影実績をA4 PDFで出力
              </button>
            </div>
          )}
        </div>
      )}

      {isSns && (
        <div className="rounded-2xl p-5 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
          <p className="font-bold mb-1 flex items-center gap-1.5"><Send size={16} color="#D6248A" /> SNS運用担当実績</p>
          <p className="text-[11px] mb-3" style={{ color: "#A9A79C" }}>④投稿を1件完了するごとに、単価がそのまま加算されます。加えて、動画制作管理に登録の無いその他案件（案件×単価）と、日付・時給×稼働時間・内訳の手入力実績を、あなた自身で登録・編集できます。</p>
          {!mySnsRow && mySnsLog.items.length === 0 && mySnsProject.items.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>{monthLabel(effectiveMonth)}の実績はまだありません。</p>}
          <div className="rounded-xl p-3 mb-2" style={{ background: "#FAF8F3" }}>
            <div className="flex items-center justify-between flex-wrap gap-2">
              <p className="text-sm font-semibold">{monthLabel(effectiveMonth)}の実績</p>
              {snsTotal > 0 && <Badge tone="teal">支払い見込み ¥{Math.round(snsTotal).toLocaleString()}</Badge>}
            </div>
            {renderStageGrid(SNS_STAGES, mySnsRow, [])}
          </div>
          <ManualProjectLogEditor
            items={mySnsProject.items} total={mySnsProject.total} editable
            onAdd={() => addMyProjectLog("sns")}
            onUpdate={updateMyProjectLog}
            onDelete={deleteMyProjectLog}
          />
          <HourlyLogEditor
            items={mySnsLog.items} total={mySnsLog.total} editable
            onAdd={addMySnsLog}
            onUpdate={updateMySnsLog}
            onDelete={deleteMySnsLog}
          />
          {(mySnsRow || mySnsLog.items.length > 0 || mySnsProject.items.length > 0) && (
            <div className="flex justify-end mt-3">
              <button onClick={() => printSection("mine-sns")} className="text-xs font-semibold px-3 py-1.5 rounded-lg border flex items-center gap-1.5" style={{ borderColor: "#DEDACD" }}>
                <FileText size={13} /> SNS運用担当実績をA4 PDFで出力
              </button>
            </div>
          )}
        </div>
      )}

      {/* PDF出力用の非表示コンテナ（印刷時のみA4サイズで表示。アプリ本体のDOMツリー外（document.body直下）に描画される）
          区分ごとに別々のコンテナを同時にDOM上へ持つため、印刷直前にbodyへ設定したdata-print-section属性でCSS側が対象を1つだけ表示する */}
      {isDirector && (
        <PrintPortal>
          <div className="printable-staff-page" data-section="mine-director">
            <h1>{monthLabel(effectiveMonth)} {currentUser.name}　ディレクター実績・支払い明細</h1>
            <table className="staff-report-total">
              <thead><tr><th>合計</th></tr></thead>
              <tbody><tr><td>¥{Math.round(directorTotal).toLocaleString()}</td></tr></tbody>
            </table>
            <p className="staff-report-meta">③チェック単価：定型¥{(parseFloat(rate.checkRate) || 0).toLocaleString()}／Aクリエイティブ¥{(parseFloat(rate.checkRateA) || 0).toLocaleString()}／Bクリエイティブ¥{(parseFloat(rate.checkRateB) || 0).toLocaleString()}／Cクリエイティブ¥{(parseFloat(rate.checkRateC) || 0).toLocaleString()}／ショートドラマ¥{(parseFloat(rate.checkRateShortDrama) || 0).toLocaleString()}／件　手入力時給（既定）：¥{(parseFloat(rate.directorHourlyRate) || 0).toLocaleString()}／時間</p>
            {renderStageTableForPdf(myDirectorRow)}
            {renderProjectLogTableForPdf(myDirectorProject.items)}
            {renderHourlyLogTableForPdf(myDirectorLog.items)}
          </div>
        </PrintPortal>
      )}
      {isEditorRole && (
        <PrintPortal>
          <div className="printable-staff-page" data-section="mine-editor">
            <h1>{monthLabel(effectiveMonth)} {currentUser.name}　動画編集者実績・支払い明細</h1>
            <table className="staff-report-total">
              <thead><tr><th>合計</th></tr></thead>
              <tbody><tr><td>¥{Math.round(editorTotal).toLocaleString()}</td></tr></tbody>
            </table>
            <p className="staff-report-meta">
              ①カット：¥{(parseFloat(rate.cutRate) || 0).toLocaleString()}／件　②初稿：¥{(parseFloat(rate.draftRate) || 0).toLocaleString()}／件
            </p>
            {renderStageTableForPdf(myEditorRow)}
            {renderProjectLogTableForPdf(myEditorProject.items)}
            {renderHourlyLogTableForPdf(myEditorLog.items)}
          </div>
        </PrintPortal>
      )}
      {isShooter && (
        <PrintPortal>
          <div className="printable-staff-page" data-section="mine-shoot">
            <h1>{monthLabel(effectiveMonth)} {currentUser.name}　撮影実績・支払い明細</h1>
            <table className="staff-report-total">
              <thead><tr><th>合計</th></tr></thead>
              <tbody><tr><td>¥{Math.round(shootTotal).toLocaleString()}</td></tr></tbody>
            </table>
            <p className="staff-report-meta">撮影単価（時給）：¥{(parseFloat(rate.shootRate) || 0).toLocaleString()}／時間　撮影単価（1件あたり・既定）：¥{(parseFloat(rate.shootProjectRate) || 0).toLocaleString()}／件</p>
            {myShoot.projectItems.length > 0 && (
              <table>
                <thead><tr><th>クライアント</th><th>案件</th><th>金額</th></tr></thead>
                <tbody>
                  {myShoot.projectItems.map((it, i) => (
                    <tr key={i}><td>{it.client}</td><td>{it.theme}</td><td>¥{Math.round(it.amount).toLocaleString()}</td></tr>
                  ))}
                </tbody>
              </table>
            )}
            {renderProjectLogTableForPdf(myShootProject.items)}
            {renderHourlyLogTableForPdf(myShoot.logItems, "shootDate", "撮影日")}
          </div>
        </PrintPortal>
      )}
      {isSns && (
        <PrintPortal>
          <div className="printable-staff-page" data-section="mine-sns">
            <h1>{monthLabel(effectiveMonth)} {currentUser.name}　SNS運用担当実績・支払い明細</h1>
            <table className="staff-report-total">
              <thead><tr><th>合計</th></tr></thead>
              <tbody><tr><td>¥{Math.round(snsTotal).toLocaleString()}</td></tr></tbody>
            </table>
            <p className="staff-report-meta">④投稿単価：¥{(parseFloat(rate.postRate) || 0).toLocaleString()}／件</p>
            {renderStageTableForPdf(mySnsRow)}
            {renderProjectLogTableForPdf(mySnsProject.items)}
            {renderHourlyLogTableForPdf(mySnsLog.items)}
          </div>
        </PrintPortal>
      )}
      <PrintPortal>
        <div className="printable-staff-page" data-section="mine-all">
          <h1>{monthLabel(effectiveMonth)} {currentUser.name}　実績・支払い明細（全体まとめ）</h1>
          <table className="staff-report-total">
            <thead>
              <tr>
                <th>合計</th>
                {isDirector && <th>ディレクター</th>}
                {isEditorRole && <th>動画編集者</th>}
                {isShooter && <th>撮影担当</th>}
                {isSns && <th>SNS運用担当</th>}
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>¥{Math.round(grandTotal).toLocaleString()}</td>
                {isDirector && <td>¥{Math.round(directorTotal).toLocaleString()}</td>}
                {isEditorRole && <td>¥{Math.round(editorTotal).toLocaleString()}</td>}
                {isShooter && <td>¥{Math.round(shootTotal).toLocaleString()}</td>}
                {isSns && <td>¥{Math.round(snsTotal).toLocaleString()}</td>}
              </tr>
            </tbody>
          </table>
          {isDirector && (
            <>
              <h2 style={{ marginTop: 10 }}>ディレクター</h2>
              {renderStageTableForPdf(myDirectorRow)}
              {renderProjectLogTableForPdf(myDirectorProject.items)}
              {renderHourlyLogTableForPdf(myDirectorLog.items)}
            </>
          )}
          {isEditorRole && (
            <>
              <h2 style={{ marginTop: 10 }}>動画編集者</h2>
              {renderStageTableForPdf(myEditorRow)}
              {renderProjectLogTableForPdf(myEditorProject.items)}
              {renderHourlyLogTableForPdf(myEditorLog.items)}
            </>
          )}
          {isShooter && (
            <>
              <h2 style={{ marginTop: 10 }}>撮影担当</h2>
              {myShoot.projectItems.length > 0 && (
                <table>
                  <thead><tr><th>クライアント</th><th>案件</th><th>金額</th></tr></thead>
                  <tbody>
                    {myShoot.projectItems.map((it, i) => (
                      <tr key={i}><td>{it.client}</td><td>{it.theme}</td><td>¥{Math.round(it.amount).toLocaleString()}</td></tr>
                    ))}
                  </tbody>
                </table>
              )}
              {renderProjectLogTableForPdf(myShootProject.items)}
              {renderHourlyLogTableForPdf(myShoot.logItems, "shootDate", "撮影日")}
            </>
          )}
          {isSns && (
            <>
              <h2 style={{ marginTop: 10 }}>SNS運用担当</h2>
              {renderStageTableForPdf(mySnsRow)}
              {renderProjectLogTableForPdf(mySnsProject.items)}
              {renderHourlyLogTableForPdf(mySnsLog.items)}
            </>
          )}
        </div>
      </PrintPortal>
    </div>
  );
}

function FinancePage({ clients, finance, setFinance, payRates, setPayRates, reels, setReels, users, shootLogs, setShootLogs, directorLogs, setDirectorLogs, editorLogs, setEditorLogs, snsLogs, setSnsLogs, manualProjectLogs, setManualProjectLogs, notificationSettings, setNotificationSettings, calendarEvents, onOpenRateSettings }) {
  const upsert = (clientId, patch) => {
    setFinance(prev => {
      const exists = prev.some(f => f.clientId === clientId);
      if (exists) return prev.map(f => f.clientId === clientId ? { ...f, ...patch } : f);
      return [...prev, { ...emptyFinance(clientId), ...patch }];
    });
  };
  const resetFinance = (clientId) => {
    setFinance(prev => prev.filter(f => f.clientId !== clientId));
  };

  const [selectedId, setSelectedId] = useState(null);
  const [confirmResetId, setConfirmResetId] = useState(null);

  const totalMonthlyRevenue = clients.reduce((sum, c) => {
    const f = finance.find(x => x.clientId === c.id);
    return sum + effectiveMonthlyFee(f);
  }, 0);

  const togglePaidMonth = (clientId, ym) => {
    const f = finance.find(x => x.clientId === clientId) || emptyFinance(clientId);
    const paid = f.paidMonths || [];
    const next = paid.includes(ym) ? paid.filter(m => m !== ym) : [...paid, ym];
    upsert(clientId, { paidMonths: next });
  };

  // ============ スタッフ実績集計・報酬計算（ディレクター／動画編集者／撮影担当／SNS運用担当の4区分に分けて管理する） ============
  // 対象月の選択肢には、動画制作管理の登録月だけでなく、スケジュールの着手・完了日や手入力ログの日付に基づく月も含める
  const monthOptions = collectPerformanceMonthOptions(reels, calendarEvents, [
    { logs: shootLogs, dateKey: "shootDate" },
    { logs: directorLogs, dateKey: "workDate" },
    { logs: editorLogs, dateKey: "workDate" },
    { logs: snsLogs, dateKey: "workDate" },
    { logs: manualProjectLogs, dateKey: "workDate" },
  ]);
  const [reportMonth, setReportMonth] = useState(monthOptions[0] || currentYearMonth());
  const effectiveMonth = reportMonth || monthOptions[0] || currentYearMonth();
  const [directorFilter, setDirectorFilter] = useState("");
  const [editorFilter, setEditorFilter] = useState("");
  const [shootStaffFilter, setShootStaffFilter] = useState("");
  const [snsFilter, setSnsFilter] = useState("");

  const rate = payRates.find(p => p.yearMonth === effectiveMonth) || emptyPayRate(effectiveMonth);
  const upsertRate = (patch) => {
    setPayRates(prev => {
      const exists = prev.some(p => p.yearMonth === effectiveMonth);
      if (exists) return prev.map(p => p.yearMonth === effectiveMonth ? { ...p, ...patch } : p);
      return [...prev, { ...emptyPayRate(effectiveMonth), ...patch }];
    });
  };

  // ③チェック通知メールの宛先設定（id="default"の1行だけを使う）
  const notifySettings = notificationSettings.find(n => n.id === "default") || emptyNotificationSettings();
  const upsertNotifySettings = (patch) => {
    setNotificationSettings(prev => {
      const exists = prev.some(n => n.id === "default");
      if (exists) return prev.map(n => n.id === "default" ? { ...n, ...patch } : n);
      return [...prev, { ...emptyNotificationSettings(), ...patch }];
    });
  };
  const [notifyEmailsDraft, setNotifyEmailsDraft] = useState((notifySettings.checkNotifyEmails || []).join(", "));
  const commitNotifyEmails = () => {
    const list = notifyEmailsDraft.split(/[,、\n]/).map(s => s.trim()).filter(Boolean);
    upsertNotifySettings({ checkNotifyEmails: list });
    setNotifyEmailsDraft(list.join(", "));
  };

  // 実績集計は月で絞り込まず全件のreelsを渡し、各集計関数の内部でスケジュールに基づく実績月の判定を行う
  const directorUsers = users.filter(u => (u.roles || []).includes("director"));
  const editorUsers = users.filter(u => (u.roles || []).includes("editor"));
  const shooterUsers = users.filter(u => (u.roles || []).includes("shooter"));
  const snsUsers = users.filter(u => (u.roles || []).includes("sns"));

  // ============ 動画編集者実績（①②の自動集計、＋手入力の時給×稼働時間、＋動画制作管理に無いその他案件の手入力） ============
  // ③チェックはディレクターの項目に計上するため、自動集計にはここには含めない
  const editorRows = computeStaffSummaries(reels, clients, editorUsers, rate, EDITOR_STAGES, editorFilter, calendarEvents, effectiveMonth);
  const allEditorRows = computeStaffSummaries(reels, clients, editorUsers, rate, EDITOR_STAGES, "", calendarEvents, effectiveMonth);
  const editorLogSummaries = computeLogSummaries(editorUsers, editorLogs, effectiveMonth, editorFilter, "workDate");
  const allEditorLogSummaries = computeLogSummaries(editorUsers, editorLogs, effectiveMonth, "", "workDate");
  const editorProjectSummaries = computeManualProjectSummaries(editorUsers, manualProjectLogs, "editor", effectiveMonth, editorFilter);
  const allEditorProjectSummaries = computeManualProjectSummaries(editorUsers, manualProjectLogs, "editor", effectiveMonth, "");
  const editorExpenseTotal = allEditorRows.reduce((sum, s) => sum + s.totalAmount, 0) + allEditorLogSummaries.reduce((sum, s) => sum + s.total, 0) + allEditorProjectSummaries.reduce((sum, s) => sum + s.total, 0);
  // 単価設定・案件ごとの個別単価編集は「報酬単価設定」ページ（RateSettingsPage）に一本化したため、
  // この経理管理ページでは編集用の案件一覧・一括設定UIは持たない

  const addEditorLog = (staffId) => {
    setEditorLogs(prev => [...prev, emptyEditorLog(staffId, effectiveMonth)]);
  };
  const updateEditorLog = (id, patch) => {
    setEditorLogs(prev => prev.map(l => l.id === id ? { ...l, ...patch } : l));
  };
  const deleteEditorLog = (id) => {
    setEditorLogs(prev => prev.filter(l => l.id !== id));
  };

  // ============ ディレクター実績（③チェックの自動集計（報酬が発生するのはこれだけ）、＋手入力の時給×稼働時間、＋その他案件の手入力） ============
  // PAID_DIRECTOR_STAGES（③チェックのみ）を使う
  const directorStaffRows = computeStaffSummaries(reels, clients, directorUsers, rate, PAID_DIRECTOR_STAGES, directorFilter, calendarEvents, effectiveMonth);
  const allDirectorStaffRows = computeStaffSummaries(reels, clients, directorUsers, rate, PAID_DIRECTOR_STAGES, "", calendarEvents, effectiveMonth);
  const directorLogSummaries = computeLogSummaries(directorUsers, directorLogs, effectiveMonth, directorFilter, "workDate");
  const allDirectorLogSummaries = computeLogSummaries(directorUsers, directorLogs, effectiveMonth, "", "workDate");
  const directorProjectSummaries = computeManualProjectSummaries(directorUsers, manualProjectLogs, "director", effectiveMonth, directorFilter);
  const allDirectorProjectSummaries = computeManualProjectSummaries(directorUsers, manualProjectLogs, "director", effectiveMonth, "");
  const directorExpenseTotal = allDirectorStaffRows.reduce((sum, s) => sum + s.totalAmount, 0) + allDirectorLogSummaries.reduce((sum, s) => sum + s.total, 0) + allDirectorProjectSummaries.reduce((sum, s) => sum + s.total, 0);

  const addDirectorLog = (staffId) => {
    setDirectorLogs(prev => [...prev, { ...emptyDirectorLog(staffId, effectiveMonth), hourlyRate: rate.directorHourlyRate || "" }]);
  };
  const updateDirectorLog = (id, patch) => {
    setDirectorLogs(prev => prev.map(l => l.id === id ? { ...l, ...patch } : l));
  };
  const deleteDirectorLog = (id) => {
    setDirectorLogs(prev => prev.filter(l => l.id !== id));
  };

  // ============ 撮影担当実績集計（①案件別報酬＋②撮影日別の時給×稼働時間＋③動画制作管理に無いその他案件の手入力。撮影担当のみ経理管理で手動編集可） ============
  const shootSummaries = computeShootSummaries(reels, clients, shooterUsers, rate, shootStaffFilter, shootLogs, effectiveMonth, calendarEvents);
  const allShootSummaries = computeShootSummaries(reels, clients, shooterUsers, rate, "", shootLogs, effectiveMonth, calendarEvents);
  const shootProjectSummaries = computeManualProjectSummaries(shooterUsers, manualProjectLogs, "shooter", effectiveMonth, shootStaffFilter);
  const allShootProjectSummaries = computeManualProjectSummaries(shooterUsers, manualProjectLogs, "shooter", effectiveMonth, "");
  const shootExpenseTotal = allShootSummaries.reduce((sum, s) => sum + s.amount, 0) + allShootProjectSummaries.reduce((sum, s) => sum + s.total, 0);

  // ①案件別報酬：動画製作管理の「撮影単価」を直接上書き編集する（未入力の案件は撮影時間×撮影単価（時給）、それも未入力なら月の撮影単価（1件あたり）で自動算出した金額を表示）
  const updateShootUnitPay = (reelId, value) => {
    setReels(prev => prev.map(r => r.id === reelId ? { ...r, shootUnitPay: value } : r));
  };

  // ②撮影日別の時給ログ：経理管理でのみ追加・編集・削除する手動入力データ
  const addShootLog = (staffId) => {
    setShootLogs(prev => [...prev, { ...emptyShootLog(staffId, effectiveMonth), hourlyRate: rate.shootRate || "" }]);
  };
  const updateShootLog = (id, patch) => {
    setShootLogs(prev => prev.map(l => l.id === id ? { ...l, ...patch } : l));
  };
  const deleteShootLog = (id) => {
    setShootLogs(prev => prev.filter(l => l.id !== id));
  };

  // ============ SNS運用担当実績（④投稿は報酬が発生しないため自動集計には含めない。手入力の時給×稼働時間、＋その他案件の手入力のみ） ============
  // ④投稿は報酬が発生しないため、経理管理の自動集計からは除外する（PAID_SNS_STAGESは空）。
  // 手入力の時給ログ・その他案件ログ（実際に発生した別の作業の報酬）は、SNS運用担当であっても引き続き記録・集計できる
  const snsRows = computeStaffSummaries(reels, clients, snsUsers, rate, PAID_SNS_STAGES, snsFilter, calendarEvents, effectiveMonth);
  const allSnsRows = computeStaffSummaries(reels, clients, snsUsers, rate, PAID_SNS_STAGES, "", calendarEvents, effectiveMonth);
  const snsLogSummaries = computeLogSummaries(snsUsers, snsLogs, effectiveMonth, snsFilter, "workDate");
  const allSnsLogSummaries = computeLogSummaries(snsUsers, snsLogs, effectiveMonth, "", "workDate");
  const snsProjectSummaries = computeManualProjectSummaries(snsUsers, manualProjectLogs, "sns", effectiveMonth, snsFilter);
  const allSnsProjectSummaries = computeManualProjectSummaries(snsUsers, manualProjectLogs, "sns", effectiveMonth, "");
  const snsExpenseTotal = allSnsRows.reduce((sum, s) => sum + s.totalAmount, 0) + allSnsLogSummaries.reduce((sum, s) => sum + s.total, 0) + allSnsProjectSummaries.reduce((sum, s) => sum + s.total, 0);

  const addSnsLog = (staffId) => {
    setSnsLogs(prev => [...prev, emptySnsLog(staffId, effectiveMonth)]);
  };
  const updateSnsLog = (id, patch) => {
    setSnsLogs(prev => prev.map(l => l.id === id ? { ...l, ...patch } : l));
  };
  const deleteSnsLog = (id) => {
    setSnsLogs(prev => prev.filter(l => l.id !== id));
  };

  // ============ 動画制作管理に登録されていない「その他案件」の手入力（案件×単価）。ディレクター・動画編集者・撮影担当・SNS運用担当のいずれの区分でも使う共通の登録・編集・削除 ============
  const addManualProjectLog = (staffId, category) => {
    setManualProjectLogs(prev => [...prev, emptyManualProjectLog(staffId, category, effectiveMonth)]);
  };
  const updateManualProjectLog = (id, patch) => {
    setManualProjectLogs(prev => prev.map(l => l.id === id ? { ...l, ...patch } : l));
  };
  const deleteManualProjectLog = (id) => {
    setManualProjectLogs(prev => prev.filter(l => l.id !== id));
  };

  // 該当月の支払い見込み合計は、各区分の絞り込みに関わらず、月全体の金額を表示する
  const grandExpenseTotal = directorExpenseTotal + editorExpenseTotal + shootExpenseTotal + snsExpenseTotal;

  // PDF出力：どの区分を印刷するかを body の data 属性に記録してから印刷する（複数の印刷用コンテナのうち対象のものだけを表示するため）
  const printSection = (section) => {
    if (typeof document !== "undefined") document.body.dataset.printSection = section;
    window.print();
  };

  // 経理管理のPDF出力で共通利用する行レンダリング（ディレクター・動画編集者・SNS運用担当は、①工程の自動集計、②手入力の時給ログ、
  // ③動画制作管理に無いその他案件の手入力、の3種類を合算して表示する。対象ユーザー一覧を渡し、いずれも実績が無い人は表示しない）
  const renderCategoryRowsForPdf = (targetUsers, staffRowsArg, hourlyLogSummariesArg, projectSummariesArg) => targetUsers.map(u => {
    const row = staffRowsArg.find(x => x.user.id === u.id) || { byStage: {}, totalAmount: 0 };
    const hourlySummary = hourlyLogSummariesArg.find(x => x.user.id === u.id) || { items: [], total: 0 };
    const projectSummary = projectSummariesArg.find(x => x.user.id === u.id) || { items: [], total: 0 };
    const total = row.totalAmount + hourlySummary.total + projectSummary.total;
    const items = Object.values(row.byStage).flatMap(x => x.items);
    if (items.length === 0 && hourlySummary.items.length === 0 && projectSummary.items.length === 0) return null;
    return (
      <div key={u.id} style={{ marginBottom: 14 }}>
        <h2>{u.name}　支払い見込み ¥{Math.round(total).toLocaleString()}</h2>
        {items.length > 0 && (
          <table>
            <thead><tr><th>クライアント</th><th>案件</th><th>工程</th><th>金額</th></tr></thead>
            <tbody>
              {items.map((it, i) => (
                <tr key={i}><td>{it.client}</td><td>{it.theme}</td><td>{it.stageLabel}</td><td>{it.amount ? `¥${Math.round(it.amount).toLocaleString()}` : "-"}</td></tr>
              ))}
            </tbody>
          </table>
        )}
        {renderProjectLogTableForPdf(projectSummary.items)}
        {renderHourlyLogTableForPdf(hourlySummary.items)}
      </div>
    );
  });

  // 撮影担当の行レンダリング（①動画製作管理の案件別報酬、②手入力のその他案件、③撮影日別の時給ログ、の3種類を合算して表示する）
  const renderShootRowsForPdf = (targetUsers, summariesArg, projectSummariesArg) => targetUsers.map(u => {
    const s = summariesArg.find(x => x.user.id === u.id) || { projectItems: [], projectTotal: 0, logItems: [], logTotal: 0, amount: 0 };
    const projectSummary = projectSummariesArg.find(x => x.user.id === u.id) || { items: [], total: 0 };
    const total = s.amount + projectSummary.total;
    if (s.projectItems.length === 0 && s.logItems.length === 0 && projectSummary.items.length === 0) return null;
    return (
      <div key={u.id} style={{ marginBottom: 14 }}>
        <h2>{u.name}（撮影）　支払い見込み ¥{Math.round(total).toLocaleString()}</h2>
        {s.projectItems.length > 0 && (
          <table>
            <thead><tr><th>クライアント</th><th>案件</th><th>金額</th></tr></thead>
            <tbody>
              {s.projectItems.map((it, i) => (
                <tr key={i}><td>{it.client}</td><td>{it.theme}</td><td>¥{Math.round(it.amount).toLocaleString()}</td></tr>
              ))}
            </tbody>
          </table>
        )}
        {renderProjectLogTableForPdf(projectSummary.items)}
        {renderHourlyLogTableForPdf(s.logItems, "shootDate", "撮影日")}
      </div>
    );
  });

  return (
    <div>
      <div className="flex items-center gap-2 mb-4">
        <Wallet size={20} />
        <h2 style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 20, fontWeight: 700 }}>経理管理（統括管理者専用）</h2>
      </div>
      <p className="text-xs mb-4" style={{ color: "#8B897F" }}>契約・請求・入金状況を管理します。この情報は統括管理者のみが閲覧できます。</p>

      <div className="rounded-2xl p-4 mb-4 flex items-center justify-between flex-wrap gap-2" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
        <div>
          <p className="font-bold mb-1 flex items-center gap-1.5"><DollarSign size={16} color="#854F0B" /> 報酬単価設定</p>
          <p className="text-[11px]" style={{ color: "#A9A79C" }}>動画編集（①②）・③チェックの単価（案件ごとの個別・一括設定を含む）と、撮影・ディレクター手入力実績の時給（既定値）を、まとめて設定できるページです。</p>
        </div>
        {onOpenRateSettings && (
          <button type="button" onClick={onOpenRateSettings} className="text-xs font-semibold px-3 py-2 rounded-lg text-white flex items-center gap-1.5 shrink-0" style={{ background: "#854F0B" }}>
            <DollarSign size={14} /> 報酬単価設定ページを開く
          </button>
        )}
      </div>

      <div className="rounded-2xl p-4 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
        <p className="font-bold mb-1 flex items-center gap-1.5"><Mail size={16} color="#0E90B8" /> ③チェック通知メール</p>
        <p className="text-[11px] mb-2" style={{ color: "#A9A79C" }}>案件が①②の工程をすべて完了し、③チェック待ちになったタイミングで、下に登録したメールアドレス宛に自動でお知らせメールを送信します。複数のアドレスに送りたい場合は、カンマ（,）区切りで入力してください。空欄のままにすると通知メールは送信されません。</p>
        <div className="flex items-center gap-2 flex-wrap">
          <TextInput
            value={notifyEmailsDraft}
            onChange={e => setNotifyEmailsDraft(e.target.value)}
            onBlur={commitNotifyEmails}
            placeholder="例：admin@example.com, director@example.com"
            style={{ flex: "1 1 320px", minWidth: 260 }}
          />
          <button type="button" onClick={commitNotifyEmails} className="text-xs font-semibold px-3 py-1.5 rounded-lg border" style={{ borderColor: "#DEDACD" }}>保存</button>
        </div>
        {(notifySettings.checkNotifyEmails || []).length > 0 && (
          <p className="text-[11px] mt-2" style={{ color: "#8B897F" }}>現在の通知先：{(notifySettings.checkNotifyEmails || []).join("、")}</p>
        )}
      </div>

      <div className="rounded-2xl p-5 mb-4" style={{ background: "#16171B" }}>
        <div className="flex items-center justify-between flex-wrap gap-2 mb-2">
          <p className="text-xs font-semibold" style={{ color: "#C7C4B6" }}>{monthLabel(effectiveMonth)}の支払い見込み合計（区分の絞り込みに関わらず月全体の金額）</p>
          <div className="flex items-center gap-2">
            <select value={effectiveMonth} onChange={e => setReportMonth(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 140 }}>
              {monthOptions.length === 0 && <option value={effectiveMonth}>{monthLabel(effectiveMonth)}</option>}
              {monthOptions.map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}
            </select>
            <button onClick={() => printSection("all")} className="text-xs font-semibold px-3 py-1.5 rounded-lg flex items-center gap-1.5" style={{ background: "#fff", color: "#16171B" }}>
              <FileText size={13} /> 全体まとめをPDFで出力
            </button>
          </div>
        </div>
        <div className="grid sm:grid-cols-3 md:grid-cols-5 gap-3">
          <div>
            <p className="text-[11px]" style={{ color: "#8B897F" }}>合計</p>
            <p className="text-2xl font-bold" style={{ color: "#fff", fontFamily: "'Space Grotesk', sans-serif" }}>¥{Math.round(grandExpenseTotal).toLocaleString()}</p>
          </div>
          <div>
            <p className="text-[11px]" style={{ color: "#8B897F" }}>ディレクター</p>
            <p className="text-lg font-bold" style={{ color: "#9C8CF0" }}>¥{Math.round(directorExpenseTotal).toLocaleString()}</p>
          </div>
          <div>
            <p className="text-[11px]" style={{ color: "#8B897F" }}>動画編集者</p>
            <p className="text-lg font-bold" style={{ color: "#5BC0D8" }}>¥{Math.round(editorExpenseTotal).toLocaleString()}</p>
          </div>
          <div>
            <p className="text-[11px]" style={{ color: "#8B897F" }}>撮影担当</p>
            <p className="text-lg font-bold" style={{ color: "#E8B34F" }}>¥{Math.round(shootExpenseTotal).toLocaleString()}</p>
          </div>
          <div>
            <p className="text-[11px]" style={{ color: "#8B897F" }}>SNS運用担当</p>
            <p className="text-lg font-bold" style={{ color: "#F080B0" }}>¥{Math.round(snsExpenseTotal).toLocaleString()}</p>
          </div>
        </div>
      </div>

      <div className="rounded-2xl p-5 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
        <p className="font-bold mb-1 flex items-center gap-1.5"><UserCog size={16} color="#5B5FC7" /> ディレクター実績集計</p>
        <p className="text-[11px] mb-3" style={{ color: "#A9A79C" }}>③チェックを1件完了するごとに、上部の「報酬単価設定」ページで設定した単価が加算されます。加えて、動画制作管理に登録の無いその他案件（案件×単価）と、日付・時給×稼働時間・内訳の手入力実績を登録できます（自分の実績ページから本人が入力することもできます）。</p>
        <div className="flex items-center gap-2 flex-wrap mb-3">
          <select value={directorFilter} onChange={e => setDirectorFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 160 }}>
            <option value="">ディレクター（全員）</option>
            {directorUsers.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </div>
        <div className="space-y-3">
          {directorUsers.filter(u => !directorFilter || u.id === directorFilter).map(u => {
            const row = directorStaffRows.find(x => x.user.id === u.id) || { byStage: {}, totalAmount: 0 };
            const logSummary = directorLogSummaries.find(x => x.user.id === u.id) || { items: [], total: 0 };
            const projectSummary = directorProjectSummaries.find(x => x.user.id === u.id) || { items: [], total: 0 };
            const total = row.totalAmount + logSummary.total + projectSummary.total;
            return (
              <div key={u.id} className="rounded-xl p-3" style={{ background: "#FAF8F3" }}>
                <div className="flex items-center justify-between flex-wrap gap-2 mb-2">
                  <p className="text-sm font-semibold">{u.name}</p>
                  {total > 0 && <Badge tone="teal">支払い見込み ¥{Math.round(total).toLocaleString()}</Badge>}
                </div>
                <div className="grid sm:grid-cols-3 gap-1.5 mb-2">
                  {DIRECTOR_STAGES.map(stage => {
                    const d = row.byStage[stage.key];
                    if (!d) return null;
                    return (
                      <div key={stage.key} className="rounded-lg p-2 text-center" style={{ background: "#fff", border: "1px solid #EFEDE4" }}>
                        <p className="text-[10px]" style={{ color: "#8B897F" }}>{stage.label}</p>
                        <p className="text-sm font-bold">{d.count}本</p>
                        {d.hasRate && <p className="text-[10px]" style={{ color: "#8B897F" }}>¥{Math.round(d.amount).toLocaleString()}</p>}
                      </div>
                    );
                  })}
                </div>
                <ManualProjectLogEditor
                  items={projectSummary.items} total={projectSummary.total} editable
                  onAdd={() => addManualProjectLog(u.id, "director")}
                  onUpdate={updateManualProjectLog}
                  onDelete={deleteManualProjectLog}
                />
                <HourlyLogEditor
                  items={logSummary.items} total={logSummary.total} editable
                  onAdd={() => addDirectorLog(u.id)}
                  onUpdate={updateDirectorLog}
                  onDelete={deleteDirectorLog}
                />
              </div>
            );
          })}
          {directorUsers.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>ディレクターの役割を持つスタッフが登録されていません。</p>}
        </div>
        {(directorStaffRows.length > 0 || directorLogSummaries.some(s => s.items.length > 0) || directorProjectSummaries.some(s => s.items.length > 0)) && (
          <div className="flex justify-end mt-3">
            <button onClick={() => printSection("director")} className="text-xs font-semibold px-3 py-1.5 rounded-lg border flex items-center gap-1.5" style={{ borderColor: "#DEDACD" }}>
              <FileText size={13} /> ディレクター実績をA4 PDFで出力
            </button>
          </div>
        )}
      </div>

      <div className="rounded-2xl p-5 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
        <p className="font-bold mb-1 flex items-center gap-1.5"><Scissors size={16} color="#0E90B8" /> 動画編集者実績集計</p>
        <p className="text-[11px] mb-3" style={{ color: "#A9A79C" }}>①②の各工程を1件完了するごとに、上部の「報酬単価設定」ページで設定した単価が加算されます（③チェックの実績はディレクターの項目に計上されます）。単価の設定・案件ごとの個別単価は「報酬単価設定」ページで行います。加えて、動画制作管理に登録の無いその他案件（案件×単価）と、日付・時給×稼働時間・内訳の手入力実績を登録できます（自分の実績ページから本人が入力することもできます）。</p>
        <div className="flex items-center gap-2 flex-wrap mb-3">
          <select value={editorFilter} onChange={e => setEditorFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 160 }}>
            <option value="">編集者（全員）</option>
            {editorUsers.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </div>

        {editorUsers.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>動画編集者の役割を持つスタッフが登録されていません。</p>}
        <div className="space-y-3">
          {editorUsers.filter(u => !editorFilter || u.id === editorFilter).map(u => {
            const row = editorRows.find(x => x.user.id === u.id) || { byStage: {}, totalAmount: 0 };
            const logSummary = editorLogSummaries.find(x => x.user.id === u.id) || { items: [], total: 0 };
            const projectSummary = editorProjectSummaries.find(x => x.user.id === u.id) || { items: [], total: 0 };
            const total = row.totalAmount + logSummary.total + projectSummary.total;
            return (
              <div key={u.id} className="rounded-xl p-3" style={{ background: "#FAF8F3" }}>
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <p className="text-sm font-semibold">{u.name}</p>
                  {total > 0 && <Badge tone="teal">支払い見込み ¥{Math.round(total).toLocaleString()}</Badge>}
                </div>
                <div className="grid sm:grid-cols-4 md:grid-cols-5 gap-1.5 mt-2 mb-2">
                  {EDITOR_STAGES.map(stage => {
                    const d = row.byStage[stage.key];
                    if (!d) return null;
                    return (
                      <div key={stage.key} className="rounded-lg p-2 text-center" style={{ background: "#fff", border: "1px solid #EFEDE4" }}>
                        <p className="text-[10px]" style={{ color: "#8B897F" }}>{stage.label}</p>
                        <p className="text-sm font-bold">{d.count}本</p>
                        {d.hasRate && <p className="text-[10px]" style={{ color: "#8B897F" }}>¥{Math.round(d.amount).toLocaleString()}</p>}
                      </div>
                    );
                  })}
                </div>
                <ManualProjectLogEditor
                  items={projectSummary.items} total={projectSummary.total} editable
                  onAdd={() => addManualProjectLog(u.id, "editor")}
                  onUpdate={updateManualProjectLog}
                  onDelete={deleteManualProjectLog}
                />
                <HourlyLogEditor
                  items={logSummary.items} total={logSummary.total} editable
                  onAdd={() => addEditorLog(u.id)}
                  onUpdate={updateEditorLog}
                  onDelete={deleteEditorLog}
                />
              </div>
            );
          })}
        </div>

        {(editorRows.length > 0 || editorLogSummaries.some(s => s.items.length > 0) || editorProjectSummaries.some(s => s.items.length > 0)) && (
          <div className="flex justify-end mt-3">
            <button onClick={() => printSection("editor")} className="text-xs font-semibold px-3 py-1.5 rounded-lg border flex items-center gap-1.5" style={{ borderColor: "#DEDACD" }}>
              <FileText size={13} /> 動画編集者実績をA4 PDFで出力
            </button>
          </div>
        )}
      </div>

      <div className="rounded-2xl p-5 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
        <p className="font-bold mb-1 flex items-center gap-1.5"><Camera size={16} color="#854F0B" /> 撮影担当実績集計（手動編集可）</p>
        <p className="text-[11px] mb-3" style={{ color: "#A9A79C" }}>撮影担当の報酬は、①案件別の1件あたりの報酬、②動画制作管理に登録の無いその他案件（案件×単価）、③撮影日別の時給×稼働時間、の3種類で管理します。①は撮影完了とした案件が自動的に一覧表示され、動画製作管理で撮影単価・撮影時間が入力されていればその金額が初期値になりますが、金額はここで自由に直接入力・上書きできます（基本の撮影単価は上部の「報酬単価設定」ページで設定します）。②③はここで手動で登録します（②③は自分の実績ページから本人が入力することもできます）。</p>
        <div className="flex items-center gap-2 flex-wrap mb-3">
          <select value={shootStaffFilter} onChange={e => setShootStaffFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 160 }}>
            <option value="">撮影（全員）</option>
            {shooterUsers.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </div>
        <div className="space-y-3">
          {shooterUsers.filter(u => !shootStaffFilter || u.id === shootStaffFilter).map(u => {
            const s = shootSummaries.find(x => x.user.id === u.id) || { projectItems: [], projectTotal: 0, logItems: [], logTotal: 0, amount: 0 };
            const projectSummary = shootProjectSummaries.find(x => x.user.id === u.id) || { items: [], total: 0 };
            const total = s.amount + projectSummary.total;
            return (
              <div key={u.id} className="rounded-xl p-3" style={{ background: "#FAF8F3" }}>
                <div className="flex items-center justify-between flex-wrap gap-2 mb-2">
                  <p className="text-sm font-semibold">{u.name}</p>
                  {total > 0 && <Badge tone="teal">支払い見込み ¥{Math.round(total).toLocaleString()}</Badge>}
                </div>

                <p className="text-[11px] font-semibold mb-1" style={{ color: "#8B897F" }}>①案件別報酬（小計 ¥{Math.round(s.projectTotal).toLocaleString()}）</p>
                {s.projectItems.length === 0 && <p className="text-[11px] mb-2" style={{ color: "#A9A79C" }}>{monthLabel(effectiveMonth)}に撮影完了とした案件はありません。</p>}
                {s.projectItems.length > 0 && (
                  <div className="space-y-1 mb-2">
                    {s.projectItems.map((it, i) => (
                      <div key={i} className="flex items-center justify-between gap-2 text-xs px-2 py-1.5 rounded-lg" style={{ background: "#fff", border: "1px solid #EFEDE4" }}>
                        <span className="truncate">{it.client}／{it.theme}{it.hours ? `（${it.hours}時間）` : ""}</span>
                        <div className="flex items-center gap-1 shrink-0">
                          <span style={{ color: "#8B897F" }}>¥</span>
                          <TextInput type="number" value={it.unitPayRaw} onChange={e => updateShootUnitPay(it.reelId, e.target.value)} placeholder={String(Math.round(it.amount))} style={{ width: 90 }} />
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <ManualProjectLogEditor
                  items={projectSummary.items} total={projectSummary.total} editable
                  onAdd={() => addManualProjectLog(u.id, "shooter")}
                  onUpdate={updateManualProjectLog}
                  onDelete={deleteManualProjectLog}
                />
                <HourlyLogEditor
                  items={s.logItems} total={s.logTotal} editable dateKey="shootDate"
                  onAdd={() => addShootLog(u.id)}
                  onUpdate={updateShootLog}
                  onDelete={deleteShootLog}
                />
              </div>
            );
          })}
          {shooterUsers.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>撮影担当の役割を持つスタッフが登録されていません。</p>}
        </div>
        {(shootSummaries.length > 0 || shootProjectSummaries.some(s => s.items.length > 0)) && (
          <div className="flex justify-end mt-3">
            <button onClick={() => printSection("shoot")} className="text-xs font-semibold px-3 py-1.5 rounded-lg border flex items-center gap-1.5" style={{ borderColor: "#DEDACD" }}>
              <FileText size={13} /> 撮影担当実績をA4 PDFで出力
            </button>
          </div>
        )}
      </div>

      <div className="rounded-2xl p-5 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
        <p className="font-bold mb-1 flex items-center gap-1.5"><Send size={16} color="#D6248A" /> SNS運用担当実績集計</p>
        <p className="text-[11px] mb-3" style={{ color: "#A9A79C" }}>④投稿は報酬が発生しないため、この集計には含まれません。動画制作管理に登録の無いその他案件（案件×単価）と、日付・時給×稼働時間・内訳の手入力実績（実際に発生した別の報酬）のみ、ここで登録・管理できます（自分の実績ページから本人が入力することもできます）。</p>
        <div className="flex items-center gap-2 flex-wrap mb-3">
          <select value={snsFilter} onChange={e => setSnsFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 160 }}>
            <option value="">SNS運用担当（全員）</option>
            {snsUsers.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </div>

        {snsUsers.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>SNS運用担当の役割を持つスタッフが登録されていません。</p>}
        <div className="space-y-3">
          {snsUsers.filter(u => !snsFilter || u.id === snsFilter).map(u => {
            const logSummary = snsLogSummaries.find(x => x.user.id === u.id) || { items: [], total: 0 };
            const projectSummary = snsProjectSummaries.find(x => x.user.id === u.id) || { items: [], total: 0 };
            const total = logSummary.total + projectSummary.total;
            return (
              <div key={u.id} className="rounded-xl p-3" style={{ background: "#FAF8F3" }}>
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <p className="text-sm font-semibold">{u.name}</p>
                  {total > 0 && <Badge tone="teal">支払い見込み ¥{Math.round(total).toLocaleString()}</Badge>}
                </div>
                <ManualProjectLogEditor
                  items={projectSummary.items} total={projectSummary.total} editable
                  onAdd={() => addManualProjectLog(u.id, "sns")}
                  onUpdate={updateManualProjectLog}
                  onDelete={deleteManualProjectLog}
                />
                <HourlyLogEditor
                  items={logSummary.items} total={logSummary.total} editable
                  onAdd={() => addSnsLog(u.id)}
                  onUpdate={updateSnsLog}
                  onDelete={deleteSnsLog}
                />
              </div>
            );
          })}
        </div>

        {(snsRows.length > 0 || snsLogSummaries.some(s => s.items.length > 0) || snsProjectSummaries.some(s => s.items.length > 0)) && (
          <div className="flex justify-end mt-3">
            <button onClick={() => printSection("sns")} className="text-xs font-semibold px-3 py-1.5 rounded-lg border flex items-center gap-1.5" style={{ borderColor: "#DEDACD" }}>
              <FileText size={13} /> SNS運用担当実績をA4 PDFで出力
            </button>
          </div>
        )}
      </div>

      {/* PDF出力用の非表示コンテナ（印刷時のみA4サイズで表示。アプリ本体のDOMツリー外（document.body直下）に描画される）
          複数の区分を同時にDOM上へ持つため、印刷直前にbodyへ設定したdata-print-section属性でCSS側が対象を1つだけ表示する */}
      <PrintPortal>
        <div className="printable-staff-page" data-section="director">
          <h1>{monthLabel(effectiveMonth)} ディレクター実績・支払い明細</h1>
          <table className="staff-report-total">
            <thead><tr><th>ディレクター合計</th></tr></thead>
            <tbody><tr><td>¥{Math.round(directorStaffRows.reduce((sum, s) => sum + s.totalAmount, 0) + directorLogSummaries.reduce((sum, s) => sum + s.total, 0) + directorProjectSummaries.reduce((sum, s) => sum + s.total, 0)).toLocaleString()}</td></tr></tbody>
          </table>
          <p className="staff-report-meta">③チェック単価：定型¥{(parseFloat(rate.checkRate) || 0).toLocaleString()}／Aクリエイティブ¥{(parseFloat(rate.checkRateA) || 0).toLocaleString()}／Bクリエイティブ¥{(parseFloat(rate.checkRateB) || 0).toLocaleString()}／Cクリエイティブ¥{(parseFloat(rate.checkRateC) || 0).toLocaleString()}／ショートドラマ¥{(parseFloat(rate.checkRateShortDrama) || 0).toLocaleString()}／件　手入力時給（既定）：¥{(parseFloat(rate.directorHourlyRate) || 0).toLocaleString()}／時間</p>
          {renderCategoryRowsForPdf(directorUsers.filter(u => !directorFilter || u.id === directorFilter), directorStaffRows, directorLogSummaries, directorProjectSummaries)}
        </div>
      </PrintPortal>
      <PrintPortal>
        <div className="printable-staff-page" data-section="editor">
          <h1>{monthLabel(effectiveMonth)} 動画編集者実績・支払い明細</h1>
          <table className="staff-report-total">
            <thead><tr><th>編集経費合計</th></tr></thead>
            <tbody><tr><td>¥{Math.round(editorRows.reduce((sum, s) => sum + s.totalAmount, 0) + editorLogSummaries.reduce((sum, s) => sum + s.total, 0) + editorProjectSummaries.reduce((sum, s) => sum + s.total, 0)).toLocaleString()}</td></tr></tbody>
          </table>
          <p className="staff-report-meta">
            ①カット：¥{(parseFloat(rate.cutRate) || 0).toLocaleString()}／件　②初稿：¥{(parseFloat(rate.draftRate) || 0).toLocaleString()}／件
          </p>
          {renderCategoryRowsForPdf(editorUsers.filter(u => !editorFilter || u.id === editorFilter), editorRows, editorLogSummaries, editorProjectSummaries)}
        </div>
      </PrintPortal>
      <PrintPortal>
        <div className="printable-staff-page" data-section="shoot">
          <h1>{monthLabel(effectiveMonth)} 撮影担当実績・支払い明細</h1>
          <table className="staff-report-total">
            <thead><tr><th>撮影経費合計</th></tr></thead>
            <tbody><tr><td>¥{Math.round(shootSummaries.reduce((sum, s) => sum + s.amount, 0) + shootProjectSummaries.reduce((sum, s) => sum + s.total, 0)).toLocaleString()}</td></tr></tbody>
          </table>
          <p className="staff-report-meta">撮影単価（時給）：¥{(parseFloat(rate.shootRate) || 0).toLocaleString()}／時間　撮影単価（1件あたり・既定）：¥{(parseFloat(rate.shootProjectRate) || 0).toLocaleString()}／件</p>
          {renderShootRowsForPdf(shooterUsers.filter(u => !shootStaffFilter || u.id === shootStaffFilter), shootSummaries, shootProjectSummaries)}
        </div>
      </PrintPortal>
      <PrintPortal>
        <div className="printable-staff-page" data-section="sns">
          <h1>{monthLabel(effectiveMonth)} SNS運用担当実績・支払い明細</h1>
          <table className="staff-report-total">
            <thead><tr><th>SNS経費合計</th></tr></thead>
            <tbody><tr><td>¥{Math.round(snsRows.reduce((sum, s) => sum + s.totalAmount, 0) + snsLogSummaries.reduce((sum, s) => sum + s.total, 0) + snsProjectSummaries.reduce((sum, s) => sum + s.total, 0)).toLocaleString()}</td></tr></tbody>
          </table>
          <p className="staff-report-meta">④投稿は報酬が発生しないため、この明細には含まれません（その他案件・手入力実績のみ記載）。</p>
          {renderCategoryRowsForPdf(snsUsers.filter(u => !snsFilter || u.id === snsFilter), snsRows, snsLogSummaries, snsProjectSummaries)}
        </div>
      </PrintPortal>
      <PrintPortal>
        <div className="printable-staff-page" data-section="all">
          <h1>{monthLabel(effectiveMonth)} 全体まとめ・支払い明細</h1>
          <table className="staff-report-total">
            <thead><tr><th>合計</th><th>ディレクター</th><th>動画編集者</th><th>撮影担当</th><th>SNS運用担当</th></tr></thead>
            <tbody>
              <tr>
                <td>¥{Math.round(grandExpenseTotal).toLocaleString()}</td>
                <td>¥{Math.round(directorExpenseTotal).toLocaleString()}</td>
                <td>¥{Math.round(editorExpenseTotal).toLocaleString()}</td>
                <td>¥{Math.round(shootExpenseTotal).toLocaleString()}</td>
                <td>¥{Math.round(snsExpenseTotal).toLocaleString()}</td>
              </tr>
            </tbody>
          </table>
          <h2 style={{ marginTop: 10 }}>ディレクター</h2>
          {renderCategoryRowsForPdf(directorUsers, allDirectorStaffRows, allDirectorLogSummaries, allDirectorProjectSummaries)}
          <h2 style={{ marginTop: 10 }}>動画編集者</h2>
          {renderCategoryRowsForPdf(editorUsers, allEditorRows, allEditorLogSummaries, allEditorProjectSummaries)}
          <h2 style={{ marginTop: 10 }}>撮影担当</h2>
          {renderShootRowsForPdf(shooterUsers, allShootSummaries, allShootProjectSummaries)}
          <h2 style={{ marginTop: 10 }}>SNS運用担当</h2>
          {renderCategoryRowsForPdf(snsUsers, allSnsRows, allSnsLogSummaries, allSnsProjectSummaries)}
        </div>
      </PrintPortal>

      <div className="rounded-2xl p-5 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
        <div className="flex items-center justify-between mb-3">
          <p className="font-bold">クライアント一覧</p>
          <Badge tone="teal">月の合計売上見込み ¥{totalMonthlyRevenue.toLocaleString()}</Badge>
        </div>
        {clients.length === 0 && <p className="text-xs" style={{ color: "#8B897F" }}>クライアントを登録すると経理情報を管理できます。</p>}
        <div className="space-y-2">
          {clients.map(c => {
            const f = finance.find(x => x.clientId === c.id) || emptyFinance(c.id);
            const isSelected = selectedId === c.id;
            const contractMonths = getContractMonths(f);
            const paidCount = (f.paidMonths || []).filter(m => contractMonths.includes(m)).length;
            const fee = effectiveMonthlyFee(f);
            return (
              <div key={c.id} className="rounded-xl overflow-hidden" style={{ border: "1px solid #EFEDE4" }}>
                <button onClick={() => setSelectedId(isSelected ? null : c.id)} className="w-full flex items-center justify-between px-4 py-3 text-left hover:bg-black/5" style={{ background: "#FAF8F3" }}>
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-semibold text-sm truncate">{c.companyName}</span>
                    <Badge tone="gray">入金 {paidCount}/{contractMonths.length}ヶ月</Badge>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-sm font-semibold">¥{fee.toLocaleString()}/月{!f.monthlyFee && f.contractFee ? "（契約料金より算出）" : ""}</span>
                    <ChevronRight size={16} style={{ transform: isSelected ? "rotate(90deg)" : "none", transition: "transform .15s" }} />
                  </div>
                </button>

                {isSelected && (
                  <div className="p-4" style={{ background: "#fff" }}>
                    <div className="grid md:grid-cols-4 gap-3">
                      <Field label="契約開始日"><TextInput type="date" value={f.contractStart} onChange={e => upsert(c.id, { contractStart: e.target.value })} /></Field>
                      <Field label="契約終了日"><TextInput type="date" value={f.contractEnd} onChange={e => upsert(c.id, { contractEnd: e.target.value })} /></Field>
                      <Field label="月額料金"><TextInput type="number" value={f.monthlyFee} onChange={e => upsert(c.id, { monthlyFee: e.target.value })} placeholder="円" /></Field>
                      <Field label="契約料金"><TextInput type="number" value={f.contractFee} onChange={e => upsert(c.id, { contractFee: e.target.value })} placeholder="円" /></Field>
                    </div>
                    {!f.monthlyFee && f.contractFee && (
                      <p className="text-[11px] mb-2" style={{ color: "#A9A79C" }}>月額料金が未入力のため、契約料金÷12ヶ月（¥{Math.round(parseFloat(f.contractFee) / 12).toLocaleString()}/月）を売上見込みに使用しています。</p>
                    )}

                    <div className="rounded-xl p-3 mt-2" style={{ background: "#FAF8F3" }}>
                      <p className="text-xs font-semibold mb-2" style={{ color: "#5F5E5A" }}>月次請求・入金管理</p>

                      <p className="text-xs font-semibold mb-1" style={{ color: "#5F5E5A" }}>請求日（月ごと）</p>
                      <div className="grid grid-cols-6 md:grid-cols-12 gap-1 mb-3">
                        {getContractMonths(f).map(ym => {
                          const [yy, mm] = ym.split("-");
                          const val = (f.billingDates || {})[ym] || "";
                          return (
                            <div key={ym} className="flex flex-col items-center gap-1">
                              <span className="text-[10px] font-semibold" style={{ color: "#8B897F" }}>{yy.slice(2)}/{parseInt(mm)}月</span>
                              <input
                                type="date"
                                value={val}
                                onChange={e => upsert(c.id, { billingDates: { ...(f.billingDates || {}), [ym]: e.target.value } })}
                                className="text-[10px] rounded-lg border px-1 py-1.5 w-full text-center"
                                style={{ borderColor: "#DEDACD", background: "#fff" }}
                              />
                            </div>
                          );
                        })}
                      </div>

                      <p className="text-xs font-semibold mt-2 mb-1" style={{ color: "#5F5E5A" }}>
                        入金ステータス（{f.contractStart && f.contractEnd ? `契約期間：${f.contractStart}〜${f.contractEnd}` : `${getContractMonths(f)[0].split("-")[0]}年度：4月〜翌3月（契約期間未設定のため）`}）
                      </p>
                      <div className="grid grid-cols-6 md:grid-cols-12 gap-1">
                        {getContractMonths(f).map(ym => {
                          const [yy, mm] = ym.split("-");
                          const paid = (f.paidMonths || []).includes(ym);
                          return (
                            <button key={ym} onClick={() => togglePaidMonth(c.id, ym)}
                              className="flex flex-col items-center gap-1 rounded-lg py-2 border"
                              style={{ borderColor: paid ? "#0E90B8" : "#DEDACD", background: paid ? "#E1F4FA" : "#fff" }}>
                              <span className="text-[10px] font-semibold" style={{ color: "#5F5E5A" }}>{yy.slice(2)}/{parseInt(mm)}月</span>
                              {paid ? <CircleCheck size={14} color="#0E90B8" /> : <Circle size={14} color="#DEDACD" />}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <Field label="備考"><TextArea rows={1} value={f.notes} onChange={e => upsert(c.id, { notes: e.target.value })} /></Field>

                    <div className="flex justify-end mt-2">
                      {confirmResetId === c.id ? (
                        <div className="flex items-center gap-2">
                          <span className="text-xs" style={{ color: "#A32D2D" }}>この経理情報をリセットしますか？</span>
                          <button onClick={() => { resetFinance(c.id); setConfirmResetId(null); }} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white" style={{ background: "#A32D2D" }}>リセットする</button>
                          <button onClick={() => setConfirmResetId(null)} className="text-xs font-semibold" style={{ color: "#8B897F" }}>キャンセル</button>
                        </div>
                      ) : (
                        <button onClick={() => setConfirmResetId(c.id)} className="text-xs font-semibold flex items-center gap-1" style={{ color: "#A32D2D" }}>
                          <Trash2 size={13} /> この経理情報をリセット
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// 経理管理「報酬単価設定」専用ページ。動画編集（①②）と③チェックの単価を、
// 月・クライアント・担当者で絞り込みながら、個別または複数選択してまとめて設定できる。
// 未入力の案件には、その案件の登録月に対応する「基本単価（月ごとの既定値）」がそのまま適用される。
function RateSettingsPage({ clients, users, reels, setReels, payRates, setPayRates, calendarEvents, onBack }) {
  const monthOptions = collectPerformanceMonthOptions(reels, calendarEvents, []);
  const [monthFilter, setMonthFilter] = useState(monthOptions[0] || currentYearMonth());
  const [clientFilter, setClientFilter] = useState("");
  // 担当者は工程ごとに個別に複数選択できるようにする（例：①カットの担当Aさんと、③チェックの担当Bさんを同時に絞り込みたい、という使い方のため）。
  // 工程（①カット／②初稿／③チェック）ごとに、それぞれ専用の
  // 担当者絞り込み欄（常に表示・複数選択可）を用意する。stageStaffFiltersは { [工程キー]: Set<担当者ID> } の形。
  const [stageStaffFilters, setStageStaffFilters] = useState({});
  // 工程ごとの絞り込みに加えて、絞り込まれた一覧そのものを担当者のチェックボックスでさらに絞り込めるようにする
  // （検索ボックスではなく、現在の一覧に実際に出ている担当者の中からチェックで選ぶ方式）
  const [resultStaffFilter, setResultStaffFilter] = useState(new Set());
  const toggleResultStaffFilter = (userId) => {
    setResultStaffFilter(prev => {
      const next = new Set(prev);
      if (next.has(userId)) next.delete(userId); else next.add(userId);
      return next;
    });
  };
  const [selectedItems, setSelectedItems] = useState(new Set());
  const [bulkPrice, setBulkPrice] = useState("");
  const toggleStageStaffFilter = (stageKey, userId) => {
    setStageStaffFilters(prev => {
      const next = new Set(prev[stageKey] || []);
      if (next.has(userId)) next.delete(userId); else next.add(userId);
      return { ...prev, [stageKey]: next };
    });
  };
  const clearStageStaffFilter = (stageKey) => {
    setStageStaffFilters(prev => ({ ...prev, [stageKey]: new Set() }));
  };

  // monthFilterが「すべての月」（空文字）の間は、基本単価がどの月のものか決まらないため編集欄を表示しない
  const rate = monthFilter ? (payRates.find(p => p.yearMonth === monthFilter) || emptyPayRate(monthFilter)) : null;
  const upsertRate = (patch) => {
    if (!monthFilter) return;
    setPayRates(prev => {
      const exists = prev.some(p => p.yearMonth === monthFilter);
      if (exists) return prev.map(p => p.yearMonth === monthFilter ? { ...p, ...patch } : p);
      return [...prev, { ...emptyPayRate(monthFilter), ...patch }];
    });
  };

  const allItems = buildRateSettingItems(reels, clients, users, payRates);
  // 月・クライアントの絞り込みは全工程共通で適用。工程ごとの担当者絞り込み（stageStaffFilters[工程キー]）は、
  // その工程の項目だけに適用され、未選択（空）の工程はその工程の全担当者を対象とする。
  const filteredItems = allItems.filter(it => {
    if (monthFilter && it.yearMonth !== monthFilter) return false;
    if (clientFilter && it.clientId !== clientFilter) return false;
    const sel = stageStaffFilters[it.stageKey];
    if (sel && sel.size > 0 && !sel.has(it.userId)) return false;
    return true;
  });
  // 工程ごとの絞り込み結果（filteredItems）に、実際に出ている担当者の一覧（重複なし）を作り、
  // そこからチェックボックスで選んだ担当者だけに、一覧をさらに絞り込む
  const resultStaffOptions = [...new Map(filteredItems.filter(it => it.userId).map(it => [it.userId, it.userName])).entries()]
    .sort((a, b) => (a[1] || "").localeCompare(b[1] || "", "ja"));
  const visibleItems = resultStaffFilter.size === 0
    ? filteredItems
    : filteredItems.filter(it => resultStaffFilter.has(it.userId));
  const clientOptions = [...new Map(allItems.map(it => [it.clientId, it.client])).entries()]
    .filter(([id]) => id)
    .sort((a, b) => (a[1] || "").localeCompare(b[1] || "", "ja"));
  // 工程ごとの担当者の選択肢（その工程の案件に実際にアサインされている担当者のみ）
  const staffOptionsByStage = {};
  RATE_SETTING_STAGES.forEach(stage => {
    staffOptionsByStage[stage.key] = [...new Map(
      allItems.filter(it => it.userId && it.stageKey === stage.key).map(it => [it.userId, it.userName])
    ).entries()].sort((a, b) => (a[1] || "").localeCompare(b[1] || "", "ja"));
  });

  const updateUnitPay = (reelId, projectRateKey, value) => {
    if (!projectRateKey) return;
    setReels(prev => prev.map(r => r.id === reelId ? { ...r, [projectRateKey]: value } : r));
  };
  const toggleItem = (itemKey) => {
    setSelectedItems(prev => {
      const next = new Set(prev);
      if (next.has(itemKey)) next.delete(itemKey); else next.add(itemKey);
      return next;
    });
  };
  const allFilteredKeys = visibleItems.map(it => `${it.reelId}:${it.projectRateKey}`);
  const allFilteredSelected = allFilteredKeys.length > 0 && allFilteredKeys.every(k => selectedItems.has(k));
  const toggleSelectAllFiltered = () => {
    setSelectedItems(prev => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        allFilteredKeys.forEach(k => next.delete(k));
      } else {
        allFilteredKeys.forEach(k => next.add(k));
      }
      return next;
    });
  };
  const applyBulkPrice = () => {
    if (selectedItems.size === 0 || bulkPrice === "") return;
    const patchesByReel = {};
    selectedItems.forEach(itemKey => {
      const sepIdx = itemKey.indexOf(":");
      const reelId = itemKey.slice(0, sepIdx);
      const projectRateKey = itemKey.slice(sepIdx + 1);
      patchesByReel[reelId] = { ...(patchesByReel[reelId] || {}), [projectRateKey]: bulkPrice };
    });
    setReels(prev => prev.map(r => patchesByReel[r.id] ? { ...r, ...patchesByReel[r.id] } : r));
    setSelectedItems(new Set());
    setBulkPrice("");
  };

  return (
    <div>
      <button type="button" onClick={onBack} className="flex items-center gap-1.5 text-xs font-semibold mb-3" style={{ color: "#8B897F" }}>
        <ArrowLeft size={14} /> 経理管理に戻る
      </button>
      <div className="flex items-center gap-2 mb-4">
        <DollarSign size={20} />
        <h2 style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 20, fontWeight: 700 }}>報酬単価設定（統括管理者専用）</h2>
      </div>
      <p className="text-xs mb-4" style={{ color: "#8B897F" }}>動画編集（①②）と③チェックの単価を、案件ごとに個別で設定できます。未入力の場合は、下の「基本単価」がその案件の登録月に応じて自動的に適用されます。撮影・ディレクターの手入力実績の時給（既定値）もここで設定します。</p>

      <div className="rounded-2xl p-4 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
        <p className="text-xs font-semibold mb-2" style={{ color: "#8B897F" }}>絞り込み</p>
        <div className="flex items-center gap-2 flex-wrap mb-2">
          <select value={monthFilter} onChange={e => setMonthFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 150 }}>
            <option value="">すべての月</option>
            {monthOptions.map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}
          </select>
          <select value={clientFilter} onChange={e => setClientFilter(e.target.value)} className={inputCls} style={{ ...inputStyle, width: 170 }}>
            <option value="">クライアント（全て）</option>
            {clientOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </div>
        <p className="text-[11px] font-semibold mb-1.5" style={{ color: "#8B897F" }}>
          工程ごとの担当者（複数選択可・例：①カットは屋宜宣一郎、③チェックは菊池亮、のように工程ごとに別々の担当者で同時に絞り込めます）
        </p>
        <div className="grid sm:grid-cols-2 md:grid-cols-3 gap-2">
          {RATE_SETTING_STAGES.map(stage => {
            const options = staffOptionsByStage[stage.key] || [];
            const sel = stageStaffFilters[stage.key] || new Set();
            return (
              <div key={stage.key}>
                <div className="flex items-center justify-between mb-0.5">
                  <p className="text-[11px] font-semibold" style={{ color: "#8B897F" }}>{stage.label}</p>
                  {sel.size > 0 && (
                    <button type="button" onClick={() => clearStageStaffFilter(stage.key)} className="text-[10px] font-semibold" style={{ color: "#854F0B" }}>
                      クリア
                    </button>
                  )}
                </div>
                <div className="rounded-lg border p-1.5 flex flex-wrap items-center gap-x-3 gap-y-1" style={{ borderColor: "#DEDACD", background: "#FAF8F3", maxHeight: 84, overflowY: "auto" }}>
                  {options.length === 0 && <span className="text-[11px] px-1" style={{ color: "#A9A79C" }}>担当者がいません</span>}
                  {options.map(([id, name]) => (
                    <label key={id} className="flex items-center gap-1 text-[11px] cursor-pointer shrink-0">
                      <input type="checkbox" checked={sel.has(id)} onChange={() => toggleStageStaffFilter(stage.key, id)} />
                      <span>{name}</span>
                    </label>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {rate && (
        <div className="rounded-2xl p-5 mb-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
          <p className="text-xs font-semibold mb-1.5" style={{ color: "#8B897F" }}>{monthLabel(monthFilter)}の基本単価（1件完了ごとの定額・未入力の案件に適用される既定値）</p>
          <div className="grid sm:grid-cols-3 md:grid-cols-6 gap-2">
            <Field label="①カット単価">
              <TextInput type="number" value={rate.cutRate} onChange={e => upsertRate({ cutRate: e.target.value })} placeholder="円" />
            </Field>
            <Field label="②初稿単価">
              <TextInput type="number" value={rate.draftRate} onChange={e => upsertRate({ draftRate: e.target.value })} placeholder="円" />
            </Field>
            <Field label="③チェック単価（定型）">
              <TextInput type="number" value={rate.checkRate} onChange={e => upsertRate({ checkRate: e.target.value })} placeholder="円" />
            </Field>
            <Field label="③チェック単価（Aクリエイティブ・〜25秒）">
              <TextInput type="number" value={rate.checkRateA} onChange={e => upsertRate({ checkRateA: e.target.value })} placeholder="円" />
            </Field>
            <Field label="③チェック単価（Bクリエイティブ・〜45秒）">
              <TextInput type="number" value={rate.checkRateB} onChange={e => upsertRate({ checkRateB: e.target.value })} placeholder="円" />
            </Field>
            <Field label="③チェック単価（Cクリエイティブ・〜60秒）">
              <TextInput type="number" value={rate.checkRateC} onChange={e => upsertRate({ checkRateC: e.target.value })} placeholder="円" />
            </Field>
            <Field label="③チェック単価（ショートドラマ）">
              <TextInput type="number" value={rate.checkRateShortDrama} onChange={e => upsertRate({ checkRateShortDrama: e.target.value })} placeholder="円" />
            </Field>
          </div>
          <p className="text-[10px] mt-1" style={{ color: "#A9A79C" }}>クリエイティブの尺区分（A／B／C）は、③チェック完了時にディレクターが判定して設定するまでは「定型」の単価が適用されます。</p>
          <p className="text-xs font-semibold mb-1.5 mt-4" style={{ color: "#8B897F" }}>{monthLabel(monthFilter)}の撮影・手入力実績の単価（既定値）</p>
          <div className="grid sm:grid-cols-3 md:grid-cols-6 gap-2">
            <Field label="撮影単価（時給）">
              <TextInput type="number" value={rate.shootRate} onChange={e => upsertRate({ shootRate: e.target.value })} placeholder="円／時間" />
            </Field>
            <Field label="撮影単価（1件あたり・時間未入力の案件の既定値）">
              <TextInput type="number" value={rate.shootProjectRate} onChange={e => upsertRate({ shootProjectRate: e.target.value })} placeholder="円／件" />
            </Field>
            <Field label="ディレクター手入力実績の時給（既定値）">
              <TextInput type="number" value={rate.directorHourlyRate} onChange={e => upsertRate({ directorHourlyRate: e.target.value })} placeholder="円／時間" />
            </Field>
          </div>
        </div>
      )}
      {!rate && (
        <p className="text-xs mb-4" style={{ color: "#A9A79C" }}>「すべての月」が選択されている間は基本単価を編集できません。特定の月を選ぶと、その月の基本単価を編集できます。</p>
      )}

      <div className="rounded-2xl p-4 mb-4" style={{ background: "#F4F2EA" }}>
        <div className="flex items-center gap-2 flex-wrap">
          <CheckSquare size={14} color="#8B897F" />
          <span className="text-[11px] font-semibold" style={{ color: "#8B897F" }}>{selectedItems.size}件選択中</span>
          <span style={{ color: "#8B897F" }}>¥</span>
          <TextInput type="number" value={bulkPrice} onChange={e => setBulkPrice(e.target.value)} placeholder="単価" style={{ width: 100 }} />
          <ConfirmButton disabled={selectedItems.size === 0 || bulkPrice === ""} onConfirm={applyBulkPrice} className="text-xs font-semibold px-3 py-1.5 rounded-lg border disabled:opacity-40" style={{ borderColor: "#DEDACD" }}>選択した案件にまとめて設定</ConfirmButton>
          {selectedItems.size > 0 && <button type="button" onClick={() => setSelectedItems(new Set())} className="text-xs px-2 py-1.5" style={{ color: "#8B897F" }}>選択解除</button>}
        </div>
      </div>

      <div className="rounded-2xl p-4" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
        <div className="mb-2">
          <div className="flex items-center justify-between mb-0.5">
            <p className="text-[11px] font-semibold" style={{ color: "#8B897F" }}>一覧の担当者でさらに絞り込む（複数選択可）</p>
            {resultStaffFilter.size > 0 && (
              <button type="button" onClick={() => setResultStaffFilter(new Set())} className="text-[10px] font-semibold" style={{ color: "#854F0B" }}>
                クリア
              </button>
            )}
          </div>
          <div className="rounded-lg border p-1.5 flex flex-wrap items-center gap-x-3 gap-y-1" style={{ borderColor: "#DEDACD", background: "#FAF8F3", maxHeight: 84, overflowY: "auto" }}>
            {resultStaffOptions.length === 0 && <span className="text-[11px] px-1" style={{ color: "#A9A79C" }}>担当者がいません</span>}
            {resultStaffOptions.map(([id, name]) => (
              <label key={id} className="flex items-center gap-1 text-[11px] cursor-pointer shrink-0">
                <input type="checkbox" checked={resultStaffFilter.has(id)} onChange={() => toggleResultStaffFilter(id)} />
                <span>{name}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="flex items-center justify-between flex-wrap gap-2 mb-2">
          <label className="flex items-center gap-1.5 text-xs font-semibold cursor-pointer" style={{ color: "#8B897F" }}>
            <input type="checkbox" checked={allFilteredSelected} onChange={toggleSelectAllFiltered} disabled={visibleItems.length === 0} />
            絞り込んだ{visibleItems.length}件をすべて選択
          </label>
        </div>
        <div className="rounded-xl p-2 space-y-1" style={{ background: "#FAF8F3", border: "1px solid #EFEDE4", maxHeight: 420, overflowY: "auto" }}>
          {visibleItems.length === 0 && <p className="text-[11px] px-1 py-2" style={{ color: "#A9A79C" }}>条件に一致する案件はありません。</p>}
          {visibleItems.map((it, i) => {
            const itemKey = `${it.reelId}:${it.projectRateKey}`;
            return (
              <div key={itemKey + "_" + i} className="flex items-center gap-2 text-xs px-2 py-1.5 rounded-lg" style={{ background: "#fff", border: "1px solid #EFEDE4" }}>
                <input type="checkbox" checked={selectedItems.has(itemKey)} onChange={() => toggleItem(itemKey)} />
                <span className="shrink-0 px-1.5 py-0.5 rounded" style={{ background: it.done ? "#E3F3EE" : "#F0EEE7", color: it.done ? "#0E8F6F" : "#8B897F", fontSize: 10 }}>{it.done ? "完了" : "未完了"}</span>
                <span className="shrink-0 px-1.5 py-0.5 rounded" style={{ background: "#F0EEE7", color: "#8B897F", fontSize: 10 }}>{monthLabel(it.yearMonth)}</span>
                <span className="shrink-0 px-1.5 py-0.5 rounded" style={{ background: "#F0EEE7", color: "#8B897F", fontSize: 10 }}>{it.stageLabel}：{it.userName}</span>
                <span className="truncate flex-1">{it.client}／{it.theme}</span>
                <span style={{ color: "#8B897F" }}>¥</span>
                <TextInput type="number" value={it.unitPayRaw} onChange={e => updateUnitPay(it.reelId, it.projectRateKey, e.target.value)} placeholder={String(Math.round(it.amount))} style={{ width: 90 }} />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function StaffForm({ user, onSave, onCancel }) {
  const [u, setU] = useState({ ...emptyUser(), ...user });
  const set = (key, val) => setU(prev => ({ ...prev, [key]: val }));

  return (
    <div className="rounded-2xl p-5 border" style={{ borderColor: "#DEDACD", background: "#fff" }}>
      <p className="font-bold text-lg mb-4" style={{ fontFamily: "'Space Grotesk', sans-serif" }}>スタッフ登録</p>

      <Field label="役割（複数選択可）">
        <div className="grid grid-cols-3 gap-2">
          {((u.roles || []).includes("admin") ? ROLES : SELECTABLE_ROLES).map(r => (
            <button key={r.key} type="button" onClick={() => set("roles", (u.roles || []).includes(r.key) ? (u.roles || []).filter(x => x !== r.key) : [...(u.roles || []), r.key])}
              className="flex flex-col items-center gap-1.5 py-3 rounded-xl border"
              style={{ borderColor: (u.roles || []).includes(r.key) ? "#16171B" : "#DEDACD", background: (u.roles || []).includes(r.key) ? "#16171B" : "#fff" }}>
              <r.icon size={18} color={(u.roles || []).includes(r.key) ? "#fff" : "#5F5E5A"} />
              <span className="text-xs font-semibold" style={{ color: (u.roles || []).includes(r.key) ? "#fff" : "#5F5E5A" }}>{r.label}</span>
            </button>
          ))}
        </div>
        {(u.roles || []).includes("admin") && <p className="text-[11px] mt-1" style={{ color: "#A9A79C" }}>統括管理者は屋宜様のみです。役割を変更すると統括管理権限が失われます。</p>}
      </Field>

      <div className="grid md:grid-cols-2 gap-x-6 mt-3">
        <Field label="名前（必須）"><TextInput value={u.name} onChange={e => set("name", e.target.value)} placeholder="山田 太郎" /></Field>
        <Field label="よみがな（音声入力での担当者認識に使用）"><TextInput value={u.reading || ""} onChange={e => set("reading", e.target.value)} placeholder="やまだ たろう" /></Field>
        <Field label="メールアドレス"><TextInput type="email" value={u.email} onChange={e => set("email", e.target.value)} placeholder="taro@example.com" /></Field>
        <p className="text-[11px] -mt-2 mb-3 md:col-span-2" style={{ color: "#A9A79C" }}>本人がこのメールアドレスでサインアップすると、このプロフィールに自動的に紐付きます。</p>
        <Field label="電話番号"><TextInput value={u.phone} onChange={e => set("phone", e.target.value)} placeholder="090-0000-0000" /></Field>
        <Field label="入社日"><TextInput type="date" value={u.joinDate} onChange={e => set("joinDate", e.target.value)} /></Field>

        <Field label="契約形態">
          <div className="grid grid-cols-2 gap-2">
            {CONTRACT_TYPES.map(t => (
              <button key={t} type="button" onClick={() => set("contractType", t)}
                className="text-xs font-semibold py-2 rounded-lg border"
                style={{ borderColor: u.contractType === t ? "#16171B" : "#DEDACD", background: u.contractType === t ? "#16171B" : "#fff", color: u.contractType === t ? "#fff" : "#5F5E5A" }}>
                {t}
              </button>
            ))}
          </div>
        </Field>
        <Field label="稼働状況">
          <div className="grid grid-cols-3 gap-2">
            {WORK_STATUSES.map(s => (
              <button key={s} type="button" onClick={() => set("workStatus", s)}
                className="text-xs font-semibold py-2 rounded-lg border"
                style={{ borderColor: u.workStatus === s ? "#16171B" : "#DEDACD", background: u.workStatus === s ? "#16171B" : "#fff", color: u.workStatus === s ? "#fff" : "#5F5E5A" }}>
                {s}
              </button>
            ))}
          </div>
        </Field>

        <Field label="得意ジャンル・スキル"><TextArea rows={2} value={u.skills} onChange={e => set("skills", e.target.value)} placeholder="営業・提案資料作成・撮影・動画編集・CANVAデザイン・SNS運用など" /></Field>
        <Field label="稼働可能曜日・時間帯"><TextArea rows={2} value={u.availability} onChange={e => set("availability", e.target.value)} placeholder="平日18時以降、土日終日 など" /></Field>

        <Field label="振込先銀行口座"><PasswordField value={u.bankAccount} onChange={e => set("bankAccount", e.target.value)} placeholder="銀行名・支店名・口座種別・口座番号・名義" /></Field>
        <Field label="備考メモ"><TextArea rows={2} value={u.notes} onChange={e => set("notes", e.target.value)} /></Field>
      </div>

      <div className="flex justify-end gap-2 mt-4">
        <button onClick={onCancel} className="text-sm font-semibold px-4 py-2 rounded-lg border" style={{ borderColor: "#DEDACD" }}>キャンセル</button>
        <ConfirmButton onConfirm={() => onSave(u)} disabled={!u.name.trim()} className="text-sm font-semibold px-4 py-2 rounded-lg text-white disabled:opacity-40" style={{ background: "#D6248A" }}>保存する</ConfirmButton>
      </div>
    </div>
  );
}

function UsersPage({ users, setUsers, currentUser }) {
  const [editing, setEditing] = useState(null);
  const [expandedId, setExpandedId] = useState(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [confirmWithdrawId, setConfirmWithdrawId] = useState(null);

  const save = (u) => {
    setUsers(prev => {
      const exists = prev.some(x => x.id === u.id);
      return exists ? prev.map(x => x.id === u.id ? u : x) : [...prev, u];
    });
    setEditing(null);
  };
  const remove = (id) => {
    if (id === currentUser.id) return;
    setUsers(prev => prev.filter(u => u.id !== id));
    setConfirmDeleteId(null);
  };
  const withdraw = (id) => {
    if (id === currentUser.id) return;
    setUsers(prev => prev.map(u => u.id === id ? { ...u, withdrawn: true, withdrawnAt: new Date().toISOString() } : u));
    setConfirmWithdrawId(null);
    setExpandedId(null);
  };
  const reinstate = (id) => {
    setUsers(prev => prev.map(u => u.id === id ? { ...u, withdrawn: false } : u));
  };

  // AI社員（①②の担当者選択にのみ使う仮想プロフィール）は実在スタッフではないため、メンバー管理の一覧には表示しない
  const realUsers = users.filter(u => u.id !== AI_STAFF_ID);
  const activeUsers = realUsers.filter(u => !u.withdrawn);
  const withdrawnUsers = realUsers.filter(u => u.withdrawn);

  if (editing) return <StaffForm user={editing} onSave={save} onCancel={() => setEditing(null)} />;

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <h2 style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 20, fontWeight: 700 }}>メンバー管理</h2>
        <button onClick={() => setEditing(emptyUser())} className="flex items-center gap-1 text-sm font-semibold px-4 py-2 rounded-lg text-white" style={{ background: "#D6248A" }}>
          <Plus size={15} /> スタッフを登録
        </button>
      </div>

      {activeUsers.length === 0 && (
        <div className="text-center py-16 rounded-2xl border border-dashed" style={{ borderColor: "#DEDACD", color: "#8B897F" }}>まだスタッフが登録されていません。</div>
      )}

      <div className="space-y-2">
        {activeUsers.map(u => {
          const expanded = expandedId === u.id;
          return (
            <div key={u.id} className="rounded-2xl overflow-hidden" style={{ background: "#fff", border: "1px solid #DEDACD" }}>
              <button onClick={() => setExpandedId(expanded ? null : u.id)} className="w-full flex items-center justify-between px-4 py-3 text-left">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-semibold text-sm truncate">{u.name}</span>
                  {u.id === currentUser.id && <Badge tone="gray">あなた</Badge>}
                </div>
                <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
                  {(u.roles || []).map(rk => (
                    <Badge key={rk} tone={ROLES.find(r => r.key === rk)?.color}>{roleLabel(rk)}</Badge>
                  ))}
                  <Badge tone={workStatusTone[u.workStatus] || "gray"}>{u.workStatus || "稼働中"}</Badge>
                  <ChevronRight size={16} style={{ transform: expanded ? "rotate(90deg)" : "none", transition: "transform .15s" }} />
                </div>
              </button>
              {expanded && (
                <div className="px-4 pb-4 pt-1 border-t" style={{ borderColor: "#EFEDE4" }}>
                  <div className="grid md:grid-cols-2 gap-x-6 gap-y-2 mt-3 text-sm">
                    <p><span style={{ color: "#8B897F" }}>メール：</span>{u.email || "―"}</p>
                    <p><span style={{ color: "#8B897F" }}>電話：</span>{u.phone || "―"}</p>
                    <p><span style={{ color: "#8B897F" }}>入社日：</span>{u.joinDate || "―"}</p>
                    <p><span style={{ color: "#8B897F" }}>契約形態：</span>{u.contractType || "―"}</p>
                    <p className="md:col-span-2"><span style={{ color: "#8B897F" }}>得意ジャンル・スキル：</span>{u.skills || "―"}</p>
                    <p className="md:col-span-2"><span style={{ color: "#8B897F" }}>稼働可能曜日・時間帯：</span>{u.availability || "―"}</p>
                    <p><span style={{ color: "#8B897F" }}>振込先銀行口座：</span>{u.bankAccount ? "••••••••（登録済み）" : "―"}</p>
                    <p className="md:col-span-2"><span style={{ color: "#8B897F" }}>備考：</span>{u.notes || "―"}</p>
                  </div>
                  <div className="flex items-center gap-2 mt-3 flex-wrap">
                    <button onClick={() => setEditing(u)} className="text-xs font-semibold px-3 py-1.5 rounded-lg border flex items-center gap-1" style={{ borderColor: "#DEDACD" }}><Pencil size={13} />編集する</button>
                    {u.id !== currentUser.id && (
                      <>
                        {confirmWithdrawId === u.id ? (
                          <>
                            <button onClick={() => withdraw(u.id)} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white" style={{ background: "#854F0B" }}>本当に辞退させる</button>
                            <button onClick={() => setConfirmWithdrawId(null)} className="text-xs font-semibold" style={{ color: "#8B897F" }}>キャンセル</button>
                          </>
                        ) : (
                          <button onClick={() => setConfirmWithdrawId(u.id)} className="text-xs font-semibold px-3 py-1.5 rounded-lg flex items-center gap-1" style={{ color: "#854F0B" }}><UserCog size={13} />辞退させる</button>
                        )}
                        {confirmDeleteId === u.id ? (
                          <>
                            <button onClick={() => remove(u.id)} className="text-xs font-semibold px-3 py-1.5 rounded-lg text-white" style={{ background: "#A32D2D" }}>本当に削除する</button>
                            <button onClick={() => setConfirmDeleteId(null)} className="text-xs font-semibold" style={{ color: "#8B897F" }}>キャンセル</button>
                          </>
                        ) : (
                          <button onClick={() => setConfirmDeleteId(u.id)} className="text-xs font-semibold px-3 py-1.5 rounded-lg flex items-center gap-1" style={{ color: "#A32D2D" }}><Trash2 size={13} />削除する</button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {withdrawnUsers.length > 0 && (
        <div className="mt-6">
          <p className="text-sm font-bold mb-2 flex items-center gap-1.5" style={{ color: "#8B897F" }}><UserCog size={15} /> 辞退者リスト（{withdrawnUsers.length}人）</p>
          <p className="text-[11px] mb-2" style={{ color: "#A9A79C" }}>辞退したスタッフは、ダッシュボードやスケジュールなどには表示されません。</p>
          <div className="space-y-2">
            {withdrawnUsers.map(u => (
              <div key={u.id} className="rounded-xl px-4 py-3 flex items-center justify-between gap-2 flex-wrap" style={{ background: "#F4F2EA" }}>
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-semibold text-sm truncate" style={{ color: "#8B897F" }}>{u.name}</span>
                  {(u.roles || []).map(rk => (
                    <Badge key={rk} tone="gray">{roleLabel(rk)}</Badge>
                  ))}
                  {u.withdrawnAt && <span className="text-[11px]" style={{ color: "#A9A79C" }}>辞退日：{u.withdrawnAt.slice(0, 10)}</span>}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <ConfirmButton onConfirm={() => reinstate(u.id)} className="text-xs font-semibold px-3 py-1.5 rounded-lg border" style={{ borderColor: "#DEDACD" }} confirmBackground="#854F0B" confirmLabel="もう一度押して復帰">復帰させる</ConfirmButton>
                  <ConfirmButton onConfirm={() => remove(u.id)} className="text-xs font-semibold px-3 py-1.5 rounded-lg" style={{ color: "#A32D2D" }}>完全に削除</ConfirmButton>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error, info) {
    console.error("ReVALUE Studio Manager crashed:", error, info);
  }
  render() {
    if (this.state.error) {
      const msg = (this.state.error && this.state.error.message) ? this.state.error.message : String(this.state.error);
      return (
        <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#16171B", padding: 24 }}>
          <div style={{ maxWidth: 480, width: "100%", background: "#FAF8F3", borderRadius: 16, padding: 24 }}>
            <p style={{ fontWeight: 700, fontSize: 16, marginBottom: 8 }}>画面の表示中にエラーが発生しました</p>
            <p style={{ fontSize: 13, color: "#5F5E5A", marginBottom: 12, lineHeight: 1.6 }}>
              下のエラー内容をClaudeに伝えていただくと、原因を特定して修正できます。まずは「最初からやり直す」でリセットをお試しください。
            </p>
            <div style={{ fontSize: 11, color: "#A32D2D", background: "#FCEBEB", borderRadius: 8, padding: 10, marginBottom: 12, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
              {msg}
            </div>
            <button
              onClick={() => { this.setState({ error: null }); }}
              style={{ background: "#D6248A", color: "#fff", padding: "8px 16px", borderRadius: 8, fontWeight: 600, fontSize: 13, border: "none", cursor: "pointer" }}
            >
              最初からやり直す
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  return (
    <ErrorBoundary>
      <AppInner />
    </ErrorBoundary>
  );
}

function AppInner() {
  const [authChecked, setAuthChecked] = useState(false);
  const [session, setSession] = useState(null);
  const [dataLoaded, setDataLoaded] = useState(false);
  const [users, setUsers] = useState([]);
  const activeUsers = useMemo(() => users.filter(u => !u.withdrawn), [users]);
  const [clients, setClients] = useState([]);
  const [reels, setReels] = useState([]);
  const [finance, setFinance] = useState([]);
  const [payRates, setPayRates] = useState([]);
  const [shootLogs, setShootLogs] = useState([]);
  const [directorLogs, setDirectorLogs] = useState([]);
  const [editorLogs, setEditorLogs] = useState([]);
  const [snsLogs, setSnsLogs] = useState([]);
  const [manualProjectLogs, setManualProjectLogs] = useState([]);
  const [notificationSettings, setNotificationSettings] = useState([]);
  const [boardPosts, setBoardPosts] = useState([]);
  const [calendarEvents, setCalendarEvents] = useState([]);
  const [reelDrafts, setReelDrafts] = useState([]);
  const [currentUser, setCurrentUser] = useState(null);
  const [page, setPage] = useState("dashboard");
  const [openClientId, setOpenClientId] = useState(null);
  const [reelsFocusClient, setReelsFocusClient] = useState(null);
  const [reelsFocusReelId, setReelsFocusReelId] = useState(null);
  const [taskSection, setTaskSection] = useState("");
  const [navOpen, setNavOpen] = useState(false);
  // PCで表示した時に、左メニューを折りたたんでコンパクトにできるようにする
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [pageHistory, setPageHistory] = useState([]);
  const [refreshing, setRefreshing] = useState(false);
  const [justRefreshed, setJustRefreshed] = useState(false);

  // 動画詳細で未保存の変更がある場合、ページ移動時に確認する
  const dirtyReelIds = useRef(new Set());
  const registerDirtyReel = (reelId, isDirty) => {
    if (isDirty) dirtyReelIds.current.add(reelId);
    else dirtyReelIds.current.delete(reelId);
  };
  const confirmLeaveIfDirty = () => {
    if (dirtyReelIds.current.size === 0) return true;
    const proceed = window.confirm("保存されていない変更があります。\n「OK」で保存せずにこのページを離れる、「キャンセル」で今の画面にとどまります。\n（変更を保存するにはキャンセルを押してから各動画の「保存する」ボタンを押してください）");
    if (proceed) dirtyReelIds.current.clear();
    return proceed;
  };

  const navigateTo = (newPage, opts = {}) => {
    if (!confirmLeaveIfDirty()) return;
    setPageHistory(prev => [...prev, { page, openClientId, reelsFocusClient, reelsFocusReelId }]);
    setPage(newPage);
    setOpenClientId(opts.openClientId ?? null);
    setReelsFocusClient(opts.reelsFocusClient ?? null);
    setReelsFocusReelId(opts.reelsFocusReelId ?? null);
  };

  const goBack = () => {
    if (!confirmLeaveIfDirty()) return;
    setPageHistory(prev => {
      if (prev.length === 0) {
        setPage("dashboard"); setOpenClientId(null); setReelsFocusClient(null); setReelsFocusReelId(null);
        return prev;
      }
      const last = prev[prev.length - 1];
      setPage(last.page);
      setOpenClientId(last.openClientId);
      setReelsFocusClient(last.reelsFocusClient);
      setReelsFocusReelId(last.reelsFocusReelId ?? null);
      return prev.slice(0, -1);
    });
  };

  const prevIds = useRef({ clients: new Set(), reels: new Set(), users: new Set(), finance: new Set(), payRates: new Set(), shootLogs: new Set(), directorLogs: new Set(), editorLogs: new Set(), snsLogs: new Set(), manualProjectLogs: new Set(), notificationSettings: new Set(), boardPosts: new Set(), calendarEvents: new Set(), reelDrafts: new Set() });
  // 各テーブルの「前回送信した時点の行オブジェクト」をid（またはidKey）ごとに保持しておき、実際に中身が変わった行だけを
  // 送信対象にする。例えばshoot_logs等は「統括管理者、または本人（staff_id一致）」しか書き込めないRLSになっているため、
  // 変更していない他人の行まで含めて丸ごと送り直してしまうと、そのRLSに弾かれて自分の変更分まで保存できなくなってしまう
  // （スタッフが自分の実績を入力しても保存できない不具合の原因）。state更新は基本的にprev.map(x => 対象 ? {...x, ...patch} : x)
  // の形で、変更していない行は同じオブジェクト参照のまま返される実装になっているため、参照が変わっていない＝中身も
  // 変わっていない行として扱ってよい。
  const prevRows = useRef({ clients: new Map(), reels: new Map(), users: new Map(), finance: new Map(), payRates: new Map(), shootLogs: new Map(), directorLogs: new Map(), editorLogs: new Map(), snsLogs: new Map(), manualProjectLogs: new Map(), notificationSettings: new Map(), boardPosts: new Map(), calendarEvents: new Map(), reelDrafts: new Map() });

  // 認証セッションの監視
  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setAuthChecked(true);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_event, sess) => {
      setSession(sess);
    });
    return () => sub.subscription.unsubscribe();
  }, []);

  // ログイン後：全データ読み込み＋自分のプロフィール特定
  const loadAllData = async () => {
    try {
      const [u, c, r, f, pr, sl, dl, el, sn, mp, ns, b, ev, rd] = await Promise.all([
        fetchAll("profiles"), fetchAll("clients"), fetchAll("reels"), fetchAll("finance", "client_id"), fetchAll("pay_rates", "year_month"), fetchAll("shoot_logs"), fetchAll("director_logs"), fetchAll("editor_logs"), fetchAll("sns_logs"), fetchAll("manual_project_logs"), fetchAll("notification_settings"), fetchAll("board_posts"), fetchAll("calendar_events"), fetchAll("reel_drafts"),
      ]);
      const normalizedReels = r.map(normalizeReel);
      setUsers(u);
      setClients(c);
      setReels(normalizedReels);
      setFinance(f);
      setPayRates(pr);
      setShootLogs(sl);
      setDirectorLogs(dl);
      setEditorLogs(el);
      setSnsLogs(sn);
      setManualProjectLogs(mp);
      setNotificationSettings(ns);
      setBoardPosts(b);
      setCalendarEvents(ev);
      setReelDrafts(rd);
      prevIds.current = {
        clients: new Set(c.map(x => x.id)),
        reels: new Set(normalizedReels.map(x => x.id)),
        users: new Set(u.map(x => x.id)),
        finance: new Set(f.map(x => x.clientId)),
        payRates: new Set(pr.map(x => x.yearMonth)),
        shootLogs: new Set(sl.map(x => x.id)),
        directorLogs: new Set(dl.map(x => x.id)),
        editorLogs: new Set(el.map(x => x.id)),
        snsLogs: new Set(sn.map(x => x.id)),
        manualProjectLogs: new Set(mp.map(x => x.id)),
        notificationSettings: new Set(ns.map(x => x.id)),
        boardPosts: new Set(b.map(x => x.id)),
        calendarEvents: new Set(ev.map(x => x.id)),
        reelDrafts: new Set(rd.map(x => x.id)),
      };
      prevRows.current = {
        clients: new Map(c.map(x => [x.id, x])),
        reels: new Map(normalizedReels.map(x => [x.id, x])),
        users: new Map(u.map(x => [x.id, x])),
        finance: new Map(f.map(x => [x.clientId, x])),
        payRates: new Map(pr.map(x => [x.yearMonth, x])),
        shootLogs: new Map(sl.map(x => [x.id, x])),
        directorLogs: new Map(dl.map(x => [x.id, x])),
        editorLogs: new Map(el.map(x => [x.id, x])),
        snsLogs: new Map(sn.map(x => [x.id, x])),
        manualProjectLogs: new Map(mp.map(x => [x.id, x])),
        notificationSettings: new Map(ns.map(x => [x.id, x])),
        boardPosts: new Map(b.map(x => [x.id, x])),
        calendarEvents: new Map(ev.map(x => [x.id, x])),
        reelDrafts: new Map(rd.map(x => [x.id, x])),
      };
      const me = u.find(x => x.authUserId === session?.user?.id);
      setCurrentUser(me || null);
      setDataLoaded(true);
    } catch (e) {
      console.error("データ読み込みに失敗しました", e);
    }
  };

  useEffect(() => {
    if (session) loadAllData();
    else { setDataLoaded(false); setCurrentUser(null); }
  }, [session]);

  const refreshData = async () => {
    setRefreshing(true);
    await loadAllData();
    setRefreshing(false);
    setJustRefreshed(true);
    setTimeout(() => setJustRefreshed(false), 2000);
  };

  // 各テーブルの変更をSupabaseへ同期（一括upsert＋削除分の反映）
  const [syncError, setSyncError] = useState("");
  // クライアントを新規作成した際など、関連する複数のテーブル（例：clients と finance）が同じタイミングで
  // 保存される場合、それぞれ独立に（別々のタイミングで）Supabaseへ送信されるため、参照先（例：finance の
  // client_id）がまだ保存し終わっていないタイミングで外部キー制約違反のエラーになることがある。
  // この種の一時的なタイミングのズレは、少し待ってからもう一度送り直せば解消することがほとんどなので、
  // 保存に失敗した場合は1回だけ自動的に再試行してから、それでも失敗した場合にのみエラー表示する。
  const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
  const makeSync = (table, idField, idKey) => {
    const attemptSync = async (rows, currentIdSet, prevIdSet) => {
      if (rows.length) await bulkUpsert(table, rows, idField);
      for (const id of prevIdSet) {
        if (!currentIdSet.has(id)) await deleteRow(table, id, idField);
      }
    };
    return async (rows) => {
      if (!dataLoaded) return;
      const currentIdSet = new Set(rows.map(r => r[idKey]));
      const prevIdSet = prevIds.current[table] || new Set();
      const prevRowMap = prevRows.current[table] || new Map();
      // 実際に追加・変更された行（＝前回送信時と同じオブジェクト参照ではない行）だけを送信対象にする。
      // 変更していない行まで含めて送ると、本人以外は書き込めないテーブルで他人の行がRLSに弾かれ、保存全体が失敗してしまう。
      const changedRows = rows.filter(r => prevRowMap.get(r[idKey]) !== r);
      try {
        try {
          await attemptSync(changedRows, currentIdSet, prevIdSet);
        } catch (firstErr) {
          await sleep(1200);
          await attemptSync(changedRows, currentIdSet, prevIdSet);
        }
        setSyncError("");
      } catch (e) {
        console.error(`sync failed for ${table}`, e);
        setSyncError(`保存に失敗しました（${table}）。もう一度お試しいただくか、通信状況をご確認ください。詳細: ${e?.message || String(e)}`);
      }
      prevIds.current[table] = currentIdSet;
      prevRows.current[table] = new Map(rows.map(r => [r[idKey], r]));
    };
  };
  const syncClients = useCallback(makeSync("clients", "id", "id"), [dataLoaded]);
  const syncReels = useCallback(makeSync("reels", "id", "id"), [dataLoaded]);
  const syncUsers = useCallback(makeSync("profiles", "id", "id"), [dataLoaded]);
  const syncFinance = useCallback(makeSync("finance", "client_id", "clientId"), [dataLoaded]);
  const syncPayRates = useCallback(makeSync("pay_rates", "year_month", "yearMonth"), [dataLoaded]);
  const syncShootLogs = useCallback(makeSync("shoot_logs", "id", "id"), [dataLoaded]);
  const syncDirectorLogs = useCallback(makeSync("director_logs", "id", "id"), [dataLoaded]);
  const syncEditorLogs = useCallback(makeSync("editor_logs", "id", "id"), [dataLoaded]);
  const syncSnsLogs = useCallback(makeSync("sns_logs", "id", "id"), [dataLoaded]);
  const syncManualProjectLogs = useCallback(makeSync("manual_project_logs", "id", "id"), [dataLoaded]);
  const syncNotificationSettings = useCallback(makeSync("notification_settings", "id", "id"), [dataLoaded]);
  const syncBoardPosts = useCallback(makeSync("board_posts", "id", "id"), [dataLoaded]);
  const syncCalendarEvents = useCallback(makeSync("calendar_events", "id", "id"), [dataLoaded]);
  const syncReelDrafts = useCallback(makeSync("reel_drafts", "id", "id"), [dataLoaded]);

  useEffect(() => { syncClients(clients); }, [clients]);
  useEffect(() => { syncReels(reels); }, [reels]);
  useEffect(() => { syncUsers(users); }, [users]);
  useEffect(() => { syncFinance(finance); }, [finance]);
  useEffect(() => { syncPayRates(payRates); }, [payRates]);
  useEffect(() => { syncShootLogs(shootLogs); }, [shootLogs]);
  useEffect(() => { syncDirectorLogs(directorLogs); }, [directorLogs]);
  useEffect(() => { syncEditorLogs(editorLogs); }, [editorLogs]);
  useEffect(() => { syncSnsLogs(snsLogs); }, [snsLogs]);
  useEffect(() => { syncManualProjectLogs(manualProjectLogs); }, [manualProjectLogs]);
  useEffect(() => { syncNotificationSettings(notificationSettings); }, [notificationSettings]);
  useEffect(() => { syncBoardPosts(boardPosts); }, [boardPosts]);
  useEffect(() => { syncCalendarEvents(calendarEvents); }, [calendarEvents]);
  useEffect(() => { syncReelDrafts(reelDrafts); }, [reelDrafts]);

  // ③チェック通知メール：①②が完了し、まだ③チェックが提出されていない状態に
  // 新しくなった動画を検知して、通知設定に登録されたメール宛先へ送信する（担当者・依頼内容の変更ではなく、
  // 「③待ちに入った」という状態の変化そのものをトリガーにするため、reels全体の変化を監視する）
  const checkReadyIdsRef = useRef(new Set());
  const checkNotifyInitRef = useRef(false);
  useEffect(() => {
    if (!dataLoaded) return;
    const currentReady = new Set(
      reels.filter(r => r.cutDone && r.draftDone && !r.checkSubmitted).map(r => r.id)
    );
    if (!checkNotifyInitRef.current) {
      // 初回のデータ読み込み時点ですでに③待ちになっている動画は、通知の対象にしない（読み込むたびに送られてしまうのを防ぐため）
      checkReadyIdsRef.current = currentReady;
      checkNotifyInitRef.current = true;
      return;
    }
    const newlyReady = [...currentReady].filter(id => !checkReadyIdsRef.current.has(id));
    checkReadyIdsRef.current = currentReady;
    if (newlyReady.length === 0) return;
    const emails = (notificationSettings.find(n => n.id === "default")?.checkNotifyEmails) || [];
    if (emails.length === 0) return;
    newlyReady.forEach(id => {
      const r = reels.find(x => x.id === id);
      if (!r) return;
      const client = clients.find(c => c.id === r.clientId);
      fetch("/api/notify/check-ready", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to: emails, clientName: client?.name || "", theme: r.theme || "", deadline: r.deadline || "" }),
      }).catch(e => console.error("③チェック通知メールの送信に失敗しました", e));
    });
  }, [reels, dataLoaded, notificationSettings, clients]);

  const goReels = (clientId) => { navigateTo("reels", { reelsFocusClient: clientId }); };
  const goReelDetail = (clientId, reelId) => { navigateTo("reels", { reelsFocusClient: clientId, reelsFocusReelId: reelId }); };
  const goTaskSection = (section) => { navigateTo("tasks"); setTaskSection(section); };
  const goClientDetail = (clientId) => { navigateTo("clients", { openClientId: clientId }); };
  const goReelDrafts = () => { navigateTo("reeldrafts"); };
  // 新規動画登録・一括新規動画登録の「下書き保存」から呼ばれる。保存した人・保存日時を記録しておき、
  // 後から「動画下書き一覧」ページで人間が内容を確認して本登録できるようにする。
  const saveReelDrafts = (drafts) => {
    const now = new Date().toISOString();
    setReelDrafts(prev => [...prev, ...drafts.map(d => ({ id: uid("reeldraft"), createdAt: now, createdBy: currentUser?.id || null, ...d }))]);
  };
  const logout = async () => { await supabase.auth.signOut(); setPage("dashboard"); };

  const [impersonating, setImpersonating] = useState(false);
  const [impersonateError, setImpersonateError] = useState("");
  const impersonate = async (targetUserId) => {
    if (!targetUserId || targetUserId === currentUser.id) return;
    setImpersonating(true);
    setImpersonateError("");
    try {
      const { data: { session: sess } } = await supabase.auth.getSession();
      const res = await fetch("/api/admin/impersonate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetUserId, accessToken: sess?.access_token }),
      });
      const data = await res.json();
      if (data.error) { setImpersonateError(data.error); setImpersonating(false); return; }
      const { error } = await supabase.auth.verifyOtp({ token_hash: data.hashedToken, type: "magiclink" });
      if (error) { setImpersonateError(error.message); setImpersonating(false); return; }
      window.location.reload();
    } catch (e) {
      setImpersonateError(e.message || "切り替えに失敗しました");
      setImpersonating(false);
    }
  };

  // 左メニューの「①カット未完成一覧」「初稿未完成一覧（カット済み）」「要チェック一覧」に表示する件数バッジ
  const cutIncompleteCount = useMemo(
    () => reels.filter(r => r.completedStages >= 2 && r.completedStages < 5 && r.editInstructions && !r.cutDone).length,
    [reels]
  );
  const draftIncompleteCount = useMemo(
    () => reels.filter(r => r.completedStages >= 2 && r.completedStages < 5 && r.editInstructions && r.cutDone && !r.draftDone).length,
    [reels]
  );
  const needCheckCount = useMemo(
    () => reels.filter(r => r.completedStages >= 2 && r.completedStages < 5 && r.editInstructions && r.cutDone && r.draftDone && !r.checkSubmitted && !r.editorSecondaryId).length,
    [reels]
  );
  // 左メニューの「編集中一覧」「チェック中一覧」に表示する件数バッジ（担当者がすでに割り当てられ、実際に作業中のもの）
  const editingCount = useMemo(
    () => reels.filter(r => r.completedStages >= 2 && r.completedStages < 5 && r.editInstructions && r.cutDone && !r.draftDone && r.draftAssigneeId).length,
    [reels]
  );
  const checkingCount = useMemo(
    () => reels.filter(r => r.completedStages >= 2 && r.completedStages < 5 && r.editInstructions && r.cutDone && r.draftDone && !r.checkSubmitted && r.editorSecondaryId).length,
    [reels]
  );
  // 左メニューの「動画下書き一覧」「クライアントの確認待ち」「投稿待ち」に表示する件数バッジ
  const reelDraftsCount = useMemo(() => reelDrafts.length, [reelDrafts]);
  const clientCheckWaitCount = useMemo(
    () => reels.filter(r => r.checkSubmitted && !r.clientConfirmed && r.completedStages < 5).length,
    [reels]
  );
  const postWaitCount = useMemo(
    () => reels.filter(r => r.clientConfirmed && r.completedStages < 5).length,
    [reels]
  );

  const navItems = useMemo(() => {
    const base = [
      { key: "dashboard", label: "ダッシュボード", icon: LayoutDashboard, roles: ["admin", "editor", "shooter", "designer"] },
      { key: "clients", label: "クライアント", icon: Users, roles: ["admin", "editor", "shooter", "designer"] },
      { key: "reels", label: "動画制作管理", icon: Video, roles: ["admin", "editor", "shooter", "designer"] },
      { key: "bulkregister", label: "一括新規動画登録", icon: Camera, roles: ["admin", "editor", "shooter", "designer"] },
      { key: "reeldrafts", label: "動画下書き一覧", icon: FileText, roles: ["admin", "editor", "shooter", "designer"], count: reelDraftsCount },
      { key: "reelcutincomplete", label: "①カット未完成一覧", icon: Scissors, roles: ["admin", "editor", "shooter", "designer"], count: cutIncompleteCount },
      { key: "reeldraftincomplete", label: "初稿未完成一覧（カット済み）", icon: MessageCircle, roles: ["admin", "editor", "shooter", "designer"], count: draftIncompleteCount },
      { key: "editing", label: "編集中一覧", icon: Pencil, roles: ["admin", "editor", "shooter", "designer"], count: editingCount },
      { key: "needcheck", label: "要チェック一覧", icon: ClipboardList, roles: ["admin", "editor", "shooter", "designer"], count: needCheckCount },
      { key: "checking", label: "チェック中一覧", icon: Loader2, roles: ["admin", "editor", "shooter", "designer"], count: checkingCount },
      { key: "clientcheckwait", label: "クライアントの確認待ち", icon: Eye, roles: ["admin", "editor", "shooter", "designer"], count: clientCheckWaitCount },
      { key: "postwait", label: "投稿待ち", icon: Send, roles: ["admin", "editor", "shooter", "designer"], count: postWaitCount },
      { key: "research", label: "リサーチ・企画", icon: Sparkles, roles: ["admin", "editor", "shooter", "designer"] },
      { key: "myperformance", label: "自分の実績", icon: Wallet, roles: ["admin", "editor", "shooter", "designer", "director", "sns"] },
      { key: "analytics", label: "分析資料", icon: BarChart3, roles: ["admin", "editor", "shooter", "designer"] },
      { key: "finance", label: "経理管理", icon: Wallet, roles: ["admin"] },
      { key: "users", label: "メンバー管理", icon: UserCog, roles: ["admin"] },
    ];
    return base.filter(i => !currentUser || i.roles.some(r => (currentUser.roles || []).includes(r)));
  }, [currentUser, cutIncompleteCount, draftIncompleteCount, needCheckCount, editingCount, checkingCount, reelDraftsCount, clientCheckWaitCount, postWaitCount]);

  if (!authChecked) {
    return <div className="min-h-screen flex items-center justify-center" style={{ background: "#16171B" }}><Loader2 className="animate-spin" color="#fff" /></div>;
  }

  if (!session) {
    return <LoginScreen onAuthed={() => {}} />;
  }

  if (!dataLoaded) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3" style={{ background: "#16171B" }}>
        <Loader2 className="animate-spin" color="#fff" />
        <p className="text-xs" style={{ color: "#8B897F" }}>データを読み込んでいます…</p>
      </div>
    );
  }

  if (!currentUser) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 px-4 text-center" style={{ background: "#16171B" }}>
        <p className="text-sm" style={{ color: "#fff" }}>プロフィールが見つかりませんでした。</p>
        <p className="text-xs" style={{ color: "#8B897F" }}>管理者にアカウントの状態をご確認ください。</p>
        <button onClick={logout} className="text-xs font-semibold px-4 py-2 rounded-lg text-white mt-2" style={{ background: "#D6248A" }}>ログアウト</button>
      </div>
    );
  }

  const openClient = clients.find(c => c.id === openClientId);

  const renderPage = () => {
    if (page === "clients" && openClient) {
      return <ClientDetail client={openClient} clients={clients} setClients={setClients} finance={finance} setFinance={setFinance} reels={reels} users={users} currentUser={currentUser} onBack={() => { if (confirmLeaveIfDirty()) setOpenClientId(null); }} onGoReels={goReels} onGoReelDetail={goReelDetail} onDirtyChange={registerDirtyReel} />;
    }
    switch (page) {
      case "dashboard": return <DashboardPage clients={clients} reels={reels} setReels={setReels} users={activeUsers} currentUser={currentUser} finance={finance} boardPosts={boardPosts} setBoardPosts={setBoardPosts} calendarEvents={calendarEvents} setCalendarEvents={setCalendarEvents} onGoReels={goReels} onGoReelDetail={goReelDetail} onGoTaskSection={goTaskSection} />;
      case "clients": return <ClientsPage clients={clients} setClients={setClients} finance={finance} setFinance={setFinance} reels={reels} users={users} currentUser={currentUser} onOpenClient={setOpenClientId} onDirtyChange={registerDirtyReel} />;
      case "reels": return <ReelsPage clients={clients} reels={reels} setReels={setReels} users={activeUsers} calendarEvents={calendarEvents} setCalendarEvents={setCalendarEvents} currentUser={currentUser} focusClientId={reelsFocusClient} focusReelId={reelsFocusReelId} onDirtyChange={registerDirtyReel} onSaveDrafts={saveReelDrafts} onGoDrafts={goReelDrafts} />;
      case "bulkregister": return <BulkNewReelPage clients={clients} reels={reels} setReels={setReels} users={activeUsers} onGoReels={goReels} onGoReelDetail={goReelDetail} onSaveDrafts={saveReelDrafts} onGoDrafts={goReelDrafts} />;
      case "reeldrafts": return <ReelDraftsPage clients={clients} users={activeUsers} reelDrafts={reelDrafts} setReelDrafts={setReelDrafts} reels={reels} setReels={setReels} currentUser={currentUser} onGoReels={goReels} />;
      case "reelcutincomplete": return <TasksPage clients={clients} reels={reels} setReels={setReels} users={activeUsers} onGoReels={goReels} onGoReelDetail={goReelDetail} onGoClient={goClientDetail} section="cutincomplete" setCalendarEvents={setCalendarEvents} />;
      case "reeldraftincomplete": return <TasksPage clients={clients} reels={reels} setReels={setReels} users={activeUsers} onGoReels={goReels} onGoReelDetail={goReelDetail} onGoClient={goClientDetail} section="draftincomplete" setCalendarEvents={setCalendarEvents} />;
      case "editing": return <TasksPage clients={clients} reels={reels} setReels={setReels} users={activeUsers} onGoReels={goReels} onGoReelDetail={goReelDetail} onGoClient={goClientDetail} section="editing" setCalendarEvents={setCalendarEvents} />;
      case "needcheck": return <TasksPage clients={clients} reels={reels} setReels={setReels} users={activeUsers} onGoReels={goReels} onGoReelDetail={goReelDetail} onGoClient={goClientDetail} section="needcheck" setCalendarEvents={setCalendarEvents} />;
      case "checking": return <TasksPage clients={clients} reels={reels} setReels={setReels} users={activeUsers} onGoReels={goReels} onGoReelDetail={goReelDetail} onGoClient={goClientDetail} section="checking" setCalendarEvents={setCalendarEvents} />;
      case "clientcheckwait": return <TasksPage clients={clients} reels={reels} setReels={setReels} users={activeUsers} onGoReels={goReels} onGoReelDetail={goReelDetail} onGoClient={goClientDetail} section="clientcheck" setCalendarEvents={setCalendarEvents} />;
      case "postwait": return <TasksPage clients={clients} reels={reels} setReels={setReels} users={activeUsers} onGoReels={goReels} onGoReelDetail={goReelDetail} onGoClient={goClientDetail} section="post" setCalendarEvents={setCalendarEvents} />;
      case "research": return <ResearchPage clients={clients} reels={reels} setReels={setReels} />;
      case "tasks": return <TasksPage clients={clients} reels={reels} setReels={setReels} users={activeUsers} onGoReels={goReels} onGoReelDetail={goReelDetail} onGoClient={goClientDetail} section={taskSection} setCalendarEvents={setCalendarEvents} />;
      case "myperformance": return <MyPerformancePage clients={clients} payRates={payRates} reels={reels} setReels={setReels} users={users} currentUser={currentUser} shootLogs={shootLogs} setShootLogs={setShootLogs} directorLogs={directorLogs} setDirectorLogs={setDirectorLogs} editorLogs={editorLogs} setEditorLogs={setEditorLogs} snsLogs={snsLogs} setSnsLogs={setSnsLogs} manualProjectLogs={manualProjectLogs} setManualProjectLogs={setManualProjectLogs} calendarEvents={calendarEvents} />;
      case "analytics": return <AnalyticsPage clients={clients} reels={reels} users={users} />;
      case "finance": return (currentUser.roles || []).includes("admin") ? <FinancePage clients={clients} finance={finance} setFinance={setFinance} payRates={payRates} setPayRates={setPayRates} reels={reels} setReels={setReels} users={users} shootLogs={shootLogs} setShootLogs={setShootLogs} directorLogs={directorLogs} setDirectorLogs={setDirectorLogs} editorLogs={editorLogs} setEditorLogs={setEditorLogs} snsLogs={snsLogs} setSnsLogs={setSnsLogs} manualProjectLogs={manualProjectLogs} setManualProjectLogs={setManualProjectLogs} notificationSettings={notificationSettings} setNotificationSettings={setNotificationSettings} calendarEvents={calendarEvents} onOpenRateSettings={() => navigateTo("financerates")} /> : null;
      case "financerates": return (currentUser.roles || []).includes("admin") ? <RateSettingsPage clients={clients} users={users} reels={reels} setReels={setReels} payRates={payRates} setPayRates={setPayRates} calendarEvents={calendarEvents} onBack={() => navigateTo("finance")} /> : null;
      case "users": return (currentUser.roles || []).includes("admin") ? <UsersPage users={users} setUsers={setUsers} currentUser={currentUser} /> : null;
      default: return null;
    }
  };

  return (
    <div style={{ fontFamily: "'Inter', sans-serif", background: "#F4F2EA", minHeight: "100vh", color: "#16171B" }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@600;700&family=Inter:wght@400;500;600;700&display=swap');
        html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
        input:disabled, textarea:disabled, select:disabled { opacity: .6; }
        ::selection { background: #D6248A; color: #fff; }
      `}</style>

      <div className="flex">
        <aside className={`fixed md:sticky z-40 top-0 left-0 h-full md:h-screen shrink-0 transition-all flex flex-col ${navOpen ? "translate-x-0" : "-translate-x-full"} md:translate-x-0 w-64 ${sidebarCollapsed ? "md:w-20" : "md:w-64"}`} style={{ background: "#16171B" }}>
          <div className="p-5 flex items-center gap-2 shrink-0">
            <div className="flex items-center justify-center shrink-0" style={{ width: 38, height: 38 }}><img src="/logo-mark.png" alt="ReVALUE" style={{ width: "100%", height: "100%", objectFit: "contain" }} /></div>
            {!sidebarCollapsed && (
              <div className="min-w-0">
                <p style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, color: "#fff", fontSize: 15, lineHeight: 1.1 }}>ReVALUE</p>
                <p style={{ color: "#8B897F", fontSize: 11 }}>Studio Manager</p>
              </div>
            )}
            {!sidebarCollapsed && (
              <button onClick={refreshData} disabled={refreshing} className="ml-auto p-1.5 rounded-lg hover:bg-white/10 shrink-0" title="最新の情報に更新">
                <RefreshCw size={16} color={justRefreshed ? "#0E90B8" : "#8B897F"} className={refreshing ? "animate-spin" : ""} />
              </button>
            )}
            <button className="md:hidden shrink-0" onClick={() => setNavOpen(false)}><X size={18} color="#fff" /></button>
          </div>
          <button
            onClick={() => setSidebarCollapsed(s => !s)}
            className="hidden md:flex items-center justify-center gap-1.5 mx-3 mb-2 py-1.5 rounded-lg hover:bg-white/10 shrink-0 text-[11px] font-semibold"
            style={{ color: "#8B897F" }}
            title={sidebarCollapsed ? "メニューを開く" : "メニューを折りたたむ"}
          >
            <ChevronRight size={14} style={{ transform: sidebarCollapsed ? "none" : "rotate(180deg)", transition: "transform .15s" }} />
            {!sidebarCollapsed && "折りたたむ"}
          </button>
          <nav className="px-3 mt-2 space-y-1 flex-1 min-h-0 overflow-y-auto pb-3">
            {navItems.map(item => {
              return (
                <button key={item.key} onClick={() => { navigateTo(item.key); setNavOpen(false); }}
                  title={sidebarCollapsed ? item.label : ""}
                  className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-sm font-semibold transition ${sidebarCollapsed ? "justify-center" : ""}`}
                  style={{ background: page === item.key ? "#D6248A" : "transparent", color: page === item.key ? "#fff" : "#B9B7AD" }}>
                  <item.icon size={17} className="shrink-0" />
                  {!sidebarCollapsed && <span className="truncate min-w-0 flex-1 text-left">{item.label}</span>}
                  {!sidebarCollapsed && typeof item.count === "number" && item.count > 0 && (
                    <span
                      className="ml-auto text-[10px] font-bold rounded-full px-1.5 py-0.5 text-center shrink-0"
                      style={{ background: page === item.key ? "rgba(255,255,255,0.25)" : "#3A3B42", color: "#fff", minWidth: 18 }}
                    >
                      {item.count}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
          <div className="w-full p-4 shrink-0">
            <div className="rounded-xl p-3" style={{ background: "#222329" }}>
              <div className={`flex items-center gap-2 ${sidebarCollapsed ? "flex-col" : "mb-2"}`}>
                <div className="rounded-full flex items-center justify-center shrink-0" style={{ width: 32, height: 32, background: "#D6248A", color: "#fff", fontWeight: 700, fontSize: 12 }} title={sidebarCollapsed ? currentUser.name : ""}>
                  {currentUser.name.slice(0, 1)}
                </div>
                {!sidebarCollapsed && (
                  <div className="min-w-0">
                    <p style={{ color: "#fff", fontSize: 13, fontWeight: 600 }} className="truncate">{currentUser.name}</p>
                    <p style={{ color: "#8B897F", fontSize: 11 }}>{roleLabels(currentUser.roles)}</p>
                  </div>
                )}
                <button onClick={logout} className={sidebarCollapsed ? "shrink-0" : "ml-auto shrink-0"} title="ログアウト"><LogOut size={15} color="#8B897F" /></button>
              </div>
              {!sidebarCollapsed && (currentUser.roles || []).includes("admin") && (
                <>
                  <select
                    value=""
                    disabled={impersonating}
                    onChange={e => impersonate(e.target.value)}
                    title="統括管理者専用：他のスタッフのアカウントに切り替え"
                    className="w-full text-xs rounded-lg px-2 py-1.5 disabled:opacity-50"
                    style={{ background: "#16171B", color: "#B9B7AD", border: "1px solid #3A3B42" }}
                  >
                    <option value="">{impersonating ? "切り替え中..." : "他のスタッフに切り替え"}</option>
                    {users.filter(u => u.id !== currentUser.id).map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                  {impersonateError && <p className="text-[11px] mt-1" style={{ color: "#F0A5A5" }}>{impersonateError}</p>}
                </>
              )}
            </div>
          </div>
        </aside>

        <main className="flex-1 min-w-0">
          <div className="md:hidden sticky top-0 z-30 flex items-center justify-between p-4 border-b" style={{ borderColor: "#DEDACD", background: "#fff" }}>
            <button onClick={() => setNavOpen(true)}><Menu size={20} /></button>
            <p style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700 }}>ReVALUE Studio</p>
            <div style={{ width: 20 }} />
          </div>
          <div className="p-4 md:p-8 max-w-6xl mx-auto">
            {syncError && (
              <div className="rounded-xl p-3 mb-4 flex items-start justify-between gap-2" style={{ background: "#FCEBEB", border: "1px solid #F0A5A5" }}>
                <p className="text-xs" style={{ color: "#A32D2D" }}>{syncError}</p>
                <button onClick={() => setSyncError("")} className="shrink-0"><X size={14} color="#A32D2D" /></button>
              </div>
            )}
            {page !== "dashboard" && (
              <button onClick={goBack} className="flex items-center gap-1 text-sm font-semibold mb-4" style={{ color: "#8B897F" }}>
                <ArrowLeft size={15} /> 戻る
              </button>
            )}
            {renderPage()}
          </div>
        </main>
      </div>
    </div>
  );
}
