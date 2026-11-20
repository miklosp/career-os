package data

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"career-ops/dashboard/internal/model"
	"career-ops/dashboard/internal/paths"

	_ "modernc.org/sqlite"
)

var (
	reReportLink = regexp.MustCompile(`\[(\d+)\]\(([^)]+)\)`)
	reScoreValue = regexp.MustCompile(`(\d+\.?\d*)/5`)
	reSummary    = regexp.MustCompile(`(?mi)^\*\*Summary:\*\*\s*(.+)`)
	reLocation   = regexp.MustCompile(`(?mi)^\*\*Location:\*\*\s*(.+)`)
	reReportURL  = regexp.MustCompile(`(?m)^\*\*URL:\*\*\s*(https?://\S+)`)
	reBatchID    = regexp.MustCompile(`(?m)^\*\*Batch ID:\*\*\s*(\d+)`)
	// reSweden matches a Location value naming Sweden, a Swedish city, or the
	// ISO code as a trailing segment ("Stockholm, SE"). Letter boundaries, not
	// \b, so non-ASCII names (Malmö, Göteborg) match whole.
	reSweden = regexp.MustCompile(`(?i)(?:^|[^\p{L}])(?:sweden|sverige|stockholm|gothenburg|göteborg|goteborg|malmö|malmo|uppsala|solna|sundbyberg|kista|lund|linköping|linkoping|västerås|vasteras|örebro|orebro|helsingborg|norrköping|norrkoping|jönköping|jonkoping|umeå|umea)(?:[^\p{L}]|$)|(?-i:,\s*SE)(?:[^\p{L}]|$)`)
)

// ParseApplications reads the user-data applications.md and returns parsed applications.
func ParseApplications(careerOpsPath string) []model.CareerApplication {
	content, err := os.ReadFile(paths.Data(careerOpsPath, "applications.md"))
	if err != nil {
		return nil
	}

	lines := strings.Split(string(content), "\n")
	apps := make([]model.CareerApplication, 0)
	rowCounter := 0

	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "# ") || strings.HasPrefix(line, "|---") || strings.HasPrefix(line, "| #") {
			continue
		}
		if !strings.HasPrefix(line, "|") {
			continue
		}

		// Detect delimiter: if line contains tabs, use tab-aware splitting
		var fields []string
		if strings.Contains(line, "\t") {
			// Mixed format: starts with "| " then tab-separated
			line = strings.TrimPrefix(line, "|")
			line = strings.TrimSpace(line)
			parts := strings.Split(line, "\t")
			for _, p := range parts {
				fields = append(fields, strings.TrimSpace(strings.Trim(p, "|")))
			}
		} else {
			// Pure pipe format
			line = strings.Trim(line, "|")
			parts := strings.Split(line, "|")
			for _, p := range parts {
				fields = append(fields, strings.TrimSpace(p))
			}
		}

		if len(fields) < 8 {
			continue
		}

		rowCounter++
		// Field 0 is the tracker NUM (e.g., "431"). Fall back to the row
		// counter when the row was malformed and didn't carry an integer.
		trackerNum := rowCounter
		if n, err := strconv.Atoi(strings.TrimSpace(fields[0])); err == nil {
			trackerNum = n
		}
		app := model.CareerApplication{
			Number:  trackerNum,
			Date:    fields[1],
			Company: fields[2],
			Role:    fields[3],
			Status:  fields[5],
			HasPDF:  strings.Contains(fields[6], "\u2705"),
		}

		// Parse score (field 4 = Score column)
		app.ScoreRaw = fields[4]
		if sm := reScoreValue.FindStringSubmatch(fields[4]); sm != nil {
			app.Score, _ = strconv.ParseFloat(sm[1], 64)
		}

		// Parse report link
		if rm := reReportLink.FindStringSubmatch(fields[7]); rm != nil {
			app.ReportNumber = rm[1]
			app.ReportPath = rm[2]
		}

		// Notes (field 8 if exists)
		if len(fields) > 8 {
			app.Notes = fields[8]
		}
		// Outcome columns (fields 9-12); absent on legacy 9-column rows.
		outcome := make([]string, 4)
		for j := range outcome {
			if len(fields) > 9+j {
				outcome[j] = fields[9+j]
			}
		}
		app.AppliedDate, app.Channel, app.FurthestStage, app.RejectionReason = outcome[0], outcome[1], outcome[2], outcome[3]

		apps = append(apps, app)
	}

	// Enrich with job URLs using 5-tier strategy:
	// 1. **URL:** field in report header (newest reports)
	// 2. **Batch ID:** in report -> batch-input.tsv URL lookup
	// 3. report_num -> batch-state completed mapping (legacy)
	// 4. scan-history.tsv (pipeline scan entries matched by company+role)
	// 5. company name fallback from batch-input.tsv
	batchURLs := loadBatchInputURLs(careerOpsPath)
	reportNumURLs := loadJobURLs(careerOpsPath)

	for i := range apps {
		if apps[i].ReportPath == "" {
			continue
		}
		fullReport := paths.User(careerOpsPath, apps[i].ReportPath)
		reportContent, err := os.ReadFile(fullReport)
		if err != nil {
			continue
		}
		header := string(reportContent)
		// Only scan the header (first 1000 bytes) for speed
		if len(header) > 1000 {
			header = header[:1000]
		}

		// Strategy 1: **URL:** in report
		if m := reReportURL.FindStringSubmatch(header); m != nil {
			apps[i].JobURL = m[1]
			continue
		}

		// Strategy 2: **Batch ID:** -> batch-input.tsv
		if m := reBatchID.FindStringSubmatch(header); m != nil {
			if url, ok := batchURLs[m[1]]; ok {
				apps[i].JobURL = url
				continue
			}
		}

		// Strategy 3: report_num -> batch-state completed mapping
		if reportNumURLs != nil {
			if url, ok := reportNumURLs[apps[i].ReportNumber]; ok {
				apps[i].JobURL = url
				continue
			}
		}
	}

	// Strategy 3.5: JD file **URL:** — the authoritative resolved canonical
	// (employer ATS URL when Voyager resolved it). Fetched rows have no
	// report yet, so reports' Strategy 1 misses them and they'd fall to
	// scan-history company-matching, which returns the linkedin.com/jobs/view
	// row. Read data/jds/{NUM}-*.md and prefer its ATS URL over a LinkedIn
	// one so dashboard `open` opens the ATS, not LinkedIn.
	enrichFromJDFiles(careerOpsPath, apps)

	markSweden(careerOpsPath, apps)

	// Strategy 4: scan-history.tsv (pipeline scan entries matched by company+role)
	enrichFromScanHistory(careerOpsPath, apps)

	// Strategy 5: company name fallback from batch-input.tsv
	enrichAppURLsByCompany(careerOpsPath, apps)

	// Hydrate Fetched rows from pending tracker-additions TSVs so the
	// dashboard can show score + report link before the user runs merge.
	hydrateFetchedFromTSVs(careerOpsPath, apps)

	return apps
}

// hydrateFetchedFromTSVs scans data/tracker-additions/*.tsv and copies
// score / report / pdf / notes onto matching Fetched rows. Status stays
// "Fetched" — the data is on disk but not yet merged into applications.md,
// so the row remains in the Fetched group until `node merge-tracker.mjs`
// runs (or the user presses `m` in the dashboard).
func hydrateFetchedFromTSVs(careerOpsPath string, apps []model.CareerApplication) {
	dir := paths.Data(careerOpsPath, "tracker-additions")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}

	type pending struct {
		score        float64
		scoreRaw     string
		hasPDF       bool
		reportPath   string
		reportNumber string
		notes        string
	}
	pendingByNum := make(map[int]pending)

	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".tsv") {
			continue
		}
		content, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			continue
		}
		line := strings.TrimSpace(strings.SplitN(string(content), "\n", 2)[0])
		if line == "" {
			continue
		}
		fields := strings.Split(line, "\t")
		if len(fields) < 8 {
			continue
		}

		num, err := strconv.Atoi(strings.TrimSpace(fields[0]))
		if err != nil {
			continue
		}

		var p pending
		p.scoreRaw = fields[5]
		if sm := reScoreValue.FindStringSubmatch(fields[5]); sm != nil {
			p.score, _ = strconv.ParseFloat(sm[1], 64)
		}
		p.hasPDF = strings.Contains(fields[6], "✅")
		if rm := reReportLink.FindStringSubmatch(fields[7]); rm != nil {
			p.reportNumber = rm[1]
			p.reportPath = rm[2]
		}
		if len(fields) > 8 {
			p.notes = fields[8]
		}
		pendingByNum[num] = p
	}

	if len(pendingByNum) == 0 {
		return
	}

	for i := range apps {
		if NormalizeStatus(apps[i].Status) != "fetched" {
			continue
		}
		p, ok := pendingByNum[apps[i].Number]
		if !ok {
			continue
		}
		if apps[i].Score == 0 && p.score > 0 {
			apps[i].Score = p.score
			apps[i].ScoreRaw = p.scoreRaw
		}
		if apps[i].ReportPath == "" {
			apps[i].ReportPath = p.reportPath
			apps[i].ReportNumber = p.reportNumber
		}
		if !apps[i].HasPDF && p.hasPDF {
			apps[i].HasPDF = true
		}
		if apps[i].Notes == "" && p.notes != "" {
			apps[i].Notes = p.notes
		}
	}
}

// loadBatchInputURLs reads batch-input.tsv and returns a map of batch ID -> job URL.
func loadBatchInputURLs(careerOpsPath string) map[string]string {
	inputPath := filepath.Join(careerOpsPath, "batch", "batch-input.tsv")
	inputData, err := os.ReadFile(inputPath)
	if err != nil {
		return nil
	}
	result := make(map[string]string)
	for _, line := range strings.Split(string(inputData), "\n") {
		fields := strings.Split(line, "\t")
		if len(fields) < 4 || fields[0] == "id" {
			continue
		}
		id := fields[0]
		notes := fields[3]
		// Extract real job URL from notes: "Title @ Company | Match% | https://actual-url"
		if idx := strings.LastIndex(notes, "| "); idx >= 0 {
			u := strings.TrimSpace(notes[idx+2:])
			if strings.HasPrefix(u, "http") {
				result[id] = u
				continue
			}
		}
		// Fallback: use JackJill URL
		if strings.HasPrefix(fields[1], "http") {
			result[id] = fields[1]
		}
	}
	return result
}

// batchEntry holds parsed data from batch-input.tsv.
type batchEntry struct {
	id      string
	url     string
	company string
	role    string
}

// loadJobURLs reads batch TSV files and returns a map of report_num -> job URL.
// Uses two strategies: (1) report_num mapping for completed jobs, (2) company name
// matching as fallback for failed/missing jobs.
func loadJobURLs(careerOpsPath string) map[string]string {
	// Read batch-input.tsv: id \t url \t source \t notes
	inputPath := filepath.Join(careerOpsPath, "batch", "batch-input.tsv")
	inputData, err := os.ReadFile(inputPath)
	if err != nil {
		return nil
	}

	// Parse batch-input: extract job URL, company, and role from notes
	entries := make(map[string]batchEntry) // keyed by id
	for _, line := range strings.Split(string(inputData), "\n") {
		fields := strings.Split(line, "\t")
		if len(fields) < 4 || fields[0] == "id" {
			continue
		}
		e := batchEntry{id: fields[0]}
		notes := fields[3]

		// Extract URL from notes: "Title @ Company | Match% | https://actual-url"
		if idx := strings.LastIndex(notes, "| "); idx >= 0 {
			u := strings.TrimSpace(notes[idx+2:])
			if strings.HasPrefix(u, "http") {
				e.url = u
			}
		}
		// Fallback: use JackJill URL from field 1
		if e.url == "" && strings.HasPrefix(fields[1], "http") {
			e.url = fields[1]
		}

		// Extract company and role: "Role @ Company | Match% | URL"
		notesPart := notes
		if pipeIdx := strings.Index(notesPart, " | "); pipeIdx >= 0 {
			notesPart = notesPart[:pipeIdx]
		}
		if atIdx := strings.LastIndex(notesPart, " @ "); atIdx >= 0 {
			e.role = strings.TrimSpace(notesPart[:atIdx])
			e.company = strings.TrimSpace(notesPart[atIdx+3:])
		}

		if e.url != "" {
			entries[fields[0]] = e
		}
	}

	// Read batch-state.tsv: id \t url \t status \t ... \t report_num \t ...
	statePath := filepath.Join(careerOpsPath, "batch", "batch-state.tsv")
	stateData, err := os.ReadFile(statePath)
	if err != nil {
		return nil
	}

	// Strategy 1: map report_num -> URL only for COMPLETED jobs
	reportToURL := make(map[string]string)
	for _, line := range strings.Split(string(stateData), "\n") {
		fields := strings.Split(line, "\t")
		if len(fields) < 6 || fields[0] == "id" {
			continue
		}
		id := fields[0]
		status := fields[2]
		reportNum := fields[5]
		if status != "completed" || reportNum == "" || reportNum == "-" {
			continue
		}
		if e, ok := entries[id]; ok {
			reportToURL[reportNum] = e.url
			if len(reportNum) < 3 {
				reportToURL[fmt.Sprintf("%03s", reportNum)] = e.url
			}
		}
	}

	return reportToURL
}

var reJDNumPrefix = regexp.MustCompile(`^(\d+)-`)

func isLinkedInJobURL(u string) bool {
	return strings.Contains(u, "linkedin.com/jobs/view")
}

// enrichFromJDFiles sets JobURL from data/jds/{NUM}-*.md's **URL:** header —
// the authoritative resolved canonical written by fetch-jd/scan-linkedin
// (employer ATS URL when resolved). Only fills apps with no URL yet or whose
// URL is a bare linkedin.com/jobs/view link, so a resolved ATS URL always
// wins for dashboard `open`. A JD that legitimately has only a LinkedIn URL
// (Easy-Apply) is kept as-is.
func enrichFromJDFiles(careerOpsPath string, apps []model.CareerApplication) {
	jdsDir := paths.Data(careerOpsPath, "jds")
	entries, err := os.ReadDir(jdsDir)
	if err != nil {
		return
	}
	byNum := make(map[string]string) // unpadded leading number -> path
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".md") {
			continue
		}
		if m := reJDNumPrefix.FindStringSubmatch(e.Name()); m != nil {
			byNum[strings.TrimLeft(m[1], "0")] = filepath.Join(jdsDir, e.Name())
		}
	}
	for i := range apps {
		cur := apps[i].JobURL
		if cur != "" && !isLinkedInJobURL(cur) {
			continue // already have a non-LinkedIn (ATS) URL
		}
		path, ok := byNum[strings.TrimLeft(strconv.Itoa(apps[i].Number), "0")]
		if !ok {
			continue
		}
		b, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		head := b
		if len(head) > 1000 {
			head = head[:1000]
		}
		m := reReportURL.FindStringSubmatch(string(head))
		if m == nil {
			continue
		}
		// Replace when we currently have nothing, or when the JD offers a
		// real ATS URL in place of a LinkedIn one.
		if cur == "" || !isLinkedInJobURL(m[1]) {
			apps[i].JobURL = m[1]
		}
	}
}

// markSweden sets InSweden from the **Location:** header of data/jds/{NUM}-*.md
// (written by the fetcher, same field lib/location-gate.mjs reads), falling
// back to the report's **Location:** line for rows whose JD file is gone.
func markSweden(careerOpsPath string, apps []model.CareerApplication) {
	jdsDir := paths.Data(careerOpsPath, "jds")
	byNum := make(map[string]string)
	if entries, err := os.ReadDir(jdsDir); err == nil {
		for _, e := range entries {
			if m := reJDNumPrefix.FindStringSubmatch(e.Name()); m != nil && strings.HasSuffix(e.Name(), ".md") {
				byNum[strings.TrimLeft(m[1], "0")] = filepath.Join(jdsDir, e.Name())
			}
		}
	}
	for i := range apps {
		path, ok := byNum[strconv.Itoa(apps[i].Number)]
		if !ok && apps[i].ReportPath != "" {
			path, ok = paths.User(careerOpsPath, apps[i].ReportPath), true
		}
		if !ok {
			continue
		}
		b, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		if len(b) > 2000 {
			b = b[:2000]
		}
		if m := reLocation.FindStringSubmatch(string(b)); m != nil {
			apps[i].InSweden = reSweden.MatchString(m[1])
		}
	}
}

// enrichFromScanHistory fills JobURL from scan-history.db (SQLite) by matching company name.
// Falls back to the legacy scan-history.tsv if the DB is not present (e.g. pre-migration checkouts).
func enrichFromScanHistory(careerOpsPath string, apps []model.CareerApplication) {
	type scanEntry struct {
		url     string
		company string
		title   string
	}
	byCompany := make(map[string][]scanEntry)

	dbPath := paths.Data(careerOpsPath, "scan-history.db")

	if _, err := os.Stat(dbPath); err == nil {
		db, err := sql.Open("sqlite", dbPath+"?mode=ro")
		if err == nil {
			defer db.Close()
			rows, err := db.Query(`SELECT url, IFNULL(company,''), IFNULL(title,'') FROM offers`)
			if err == nil {
				defer rows.Close()
				for rows.Next() {
					var url, company, title string
					if rows.Scan(&url, &company, &title) != nil {
						continue
					}
					if url == "" || !strings.HasPrefix(url, "http") {
						continue
					}
					key := normalizeCompany(company)
					byCompany[key] = append(byCompany[key], scanEntry{url: url, company: company, title: title})
				}
			}
		}
	} else {
		// Legacy TSV fallback.
		scanPath := paths.Data(careerOpsPath, "scan-history.tsv")
		scanData, err := os.ReadFile(scanPath)
		if err != nil {
			return
		}
		for _, line := range strings.Split(string(scanData), "\n") {
			fields := strings.Split(line, "\t")
			if len(fields) < 5 || fields[0] == "url" {
				continue
			}
			url := fields[0]
			company := fields[4]
			title := fields[3]
			if url == "" || !strings.HasPrefix(url, "http") {
				continue
			}
			key := normalizeCompany(company)
			byCompany[key] = append(byCompany[key], scanEntry{url: url, company: company, title: title})
		}
	}

	for i := range apps {
		if apps[i].JobURL != "" {
			continue
		}
		key := normalizeCompany(apps[i].Company)
		matches := byCompany[key]
		if len(matches) == 1 {
			apps[i].JobURL = matches[0].url
		} else if len(matches) > 1 {
			// Multiple entries: pick best role match
			appRole := strings.ToLower(apps[i].Role)
			best := matches[0].url
			bestScore := 0
			for _, m := range matches {
				score := 0
				mTitle := strings.ToLower(m.title)
				for _, word := range strings.Fields(appRole) {
					if len(word) > 2 && strings.Contains(mTitle, word) {
						score++
					}
				}
				if score > bestScore {
					bestScore = score
					best = m.url
				}
			}
			apps[i].JobURL = best
		}
	}
}

// normalizeCompany strips common suffixes and lowercases a company name.
func normalizeCompany(name string) string {
	s := strings.ToLower(strings.TrimSpace(name))
	for _, suffix := range []string{" inc.", " inc", " llc", " ltd", " corp", " corporation", " technologies", " technology", " group", " co."} {
		s = strings.TrimSuffix(s, suffix)
	}
	return strings.TrimSpace(s)
}

// enrichAppURLsByCompany fills in JobURL for apps that didn't get one via report_num mapping.
// It matches by company name from batch-input.tsv notes.
func enrichAppURLsByCompany(careerOpsPath string, apps []model.CareerApplication) {
	inputPath := filepath.Join(careerOpsPath, "batch", "batch-input.tsv")
	inputData, err := os.ReadFile(inputPath)
	if err != nil {
		return
	}

	// Build company -> []entry index
	type entry struct {
		role string
		url  string
	}
	byCompany := make(map[string][]entry)
	for _, line := range strings.Split(string(inputData), "\n") {
		fields := strings.Split(line, "\t")
		if len(fields) < 4 || fields[0] == "id" {
			continue
		}
		notes := fields[3]
		var url string
		if idx := strings.LastIndex(notes, "| "); idx >= 0 {
			u := strings.TrimSpace(notes[idx+2:])
			if strings.HasPrefix(u, "http") {
				url = u
			}
		}
		if url == "" && strings.HasPrefix(fields[1], "http") {
			url = fields[1]
		}
		if url == "" {
			continue
		}
		notesPart := notes
		if pipeIdx := strings.Index(notesPart, " | "); pipeIdx >= 0 {
			notesPart = notesPart[:pipeIdx]
		}
		if atIdx := strings.LastIndex(notesPart, " @ "); atIdx >= 0 {
			role := strings.TrimSpace(notesPart[:atIdx])
			company := strings.TrimSpace(notesPart[atIdx+3:])
			key := normalizeCompany(company)
			byCompany[key] = append(byCompany[key], entry{role: role, url: url})
		}
	}

	for i := range apps {
		if apps[i].JobURL != "" {
			continue
		}
		key := normalizeCompany(apps[i].Company)
		matches := byCompany[key]
		if len(matches) == 1 {
			apps[i].JobURL = matches[0].url
		} else if len(matches) > 1 {
			// Multiple entries for same company: pick best role match
			appRole := strings.ToLower(apps[i].Role)
			best := matches[0].url
			bestScore := 0
			for _, m := range matches {
				score := 0
				mRole := strings.ToLower(m.role)
				// Count matching words
				for _, word := range strings.Fields(appRole) {
					if len(word) > 2 && strings.Contains(mRole, word) {
						score++
					}
				}
				if score > bestScore {
					bestScore = score
					best = m.url
				}
			}
			apps[i].JobURL = best
		}
	}
}

// ComputeMetrics calculates aggregate metrics from applications.
func ComputeMetrics(apps []model.CareerApplication) model.PipelineMetrics {
	m := model.PipelineMetrics{
		Total:    len(apps),
		ByStatus: make(map[string]int),
	}

	var totalScore float64
	var scored int

	for _, app := range apps {
		status := NormalizeStatus(app.Status)
		m.ByStatus[status]++

		if app.Score > 0 {
			totalScore += app.Score
			scored++
			if app.Score > m.TopScore {
				m.TopScore = app.Score
			}
		}
		if app.HasPDF {
			m.WithPDF++
		}
		if status != "skip" && status != "rejected" && status != "discarded" && status != "expired" {
			m.Actionable++
		}
	}

	if scored > 0 {
		m.AvgScore = totalScore / float64(scored)
	}

	return m
}

// NormalizeStatus normalizes raw status text to a canonical form.
// Aliases match states.yml -- keep in sync with career-ops/states.yml
func NormalizeStatus(raw string) string {
	// Strip markdown bold and trailing dates
	s := strings.ReplaceAll(raw, "**", "")
	s = strings.TrimSpace(strings.ToLower(s))
	// Strip trailing date (e.g., "aplicado 2026-03-12")
	if idx := strings.Index(s, " 202"); idx > 0 {
		s = strings.TrimSpace(s[:idx])
	}

	switch {
	// Most restrictive first — accepts both English and Spanish
	case strings.Contains(s, "skipped-location") || strings.Contains(s, "location-skip") || strings.Contains(s, "geo-skip"):
		return "skipped-location"
	case strings.Contains(s, "fetched") || strings.Contains(s, "pending-eval") || s == "queued":
		return "fetched"
	case strings.Contains(s, "no aplicar") || strings.Contains(s, "no_aplicar") || s == "skip" || strings.Contains(s, "geo blocker"):
		return "skip"
	case strings.Contains(s, "interview") || strings.Contains(s, "entrevista"):
		return "interview"
	case s == "offer" || strings.Contains(s, "oferta"):
		return "offer"
	case strings.Contains(s, "responded") || strings.Contains(s, "respondido"):
		return "responded"
	case strings.Contains(s, "applied") || strings.Contains(s, "aplicado") || s == "enviada" || s == "aplicada" || s == "sent":
		return "applied"
	case strings.Contains(s, "rejected") || strings.Contains(s, "rechazado") || s == "rechazada":
		return "rejected"
	case strings.Contains(s, "expired") || s == "closed" || s == "cerrada":
		return "expired"
	case strings.Contains(s, "discarded") || strings.Contains(s, "descartado") || s == "descartada" || s == "cancelada" ||
		strings.HasPrefix(s, "duplicado") || strings.HasPrefix(s, "dup"):
		return "discarded"
	case strings.Contains(s, "evaluated") || strings.Contains(s, "evaluada") || s == "condicional" || s == "hold" || s == "monitor" || s == "evaluar" || s == "verificar":
		return "evaluated"
	default:
		return s
	}
}

// LoadReportSummary extracts key fields from a report file.
func LoadReportSummary(careerOpsPath, reportPath string) (summary, location string) {
	fullPath := paths.User(careerOpsPath, reportPath)
	content, err := os.ReadFile(fullPath)
	if err != nil {
		return
	}
	text := string(content)

	if m := reSummary.FindStringSubmatch(text); m != nil {
		summary = cleanTableCell(m[1])
	}

	if m := reLocation.FindStringSubmatch(text); m != nil {
		location = cleanTableCell(m[1])
	}

	if len(summary) > 200 {
		summary = summary[:197] + "..."
	}

	return
}

// ReportModTime returns the report file's mtime, or the zero time if it is unreadable.
func ReportModTime(careerOpsPath, reportPath string) time.Time {
	info, err := os.Stat(paths.User(careerOpsPath, reportPath))
	if err != nil {
		return time.Time{}
	}
	return info.ModTime()
}

// UpdateApplicationStatus updates the status of an application in applications.md.
func UpdateApplicationStatus(careerOpsPath string, app model.CareerApplication, newStatus string) error {
	filePath := paths.Data(careerOpsPath, "applications.md")
	content, err := os.ReadFile(filePath)
	if err != nil {
		return err
	}

	lines := strings.Split(string(content), "\n")
	found := false

	for i, line := range lines {
		if !strings.HasPrefix(strings.TrimSpace(line), "|") {
			continue
		}
		if !rowMatches(line, app) {
			continue
		}
		updated, ok := setStatusCell(line, newStatus)
		if !ok {
			return fmt.Errorf("malformed tracker row for #%d: cannot locate status cell", app.Number)
		}
		if NormalizeStatus(newStatus) == "applied" {
			updated = fillAppliedDate(updated, time.Now().Format("2006-01-02"))
		}
		lines[i] = updated
		found = true
		break
	}

	if !found {
		return fmt.Errorf("application not found: #%d (report %q)", app.Number, app.ReportNumber)
	}

	return os.WriteFile(filePath, []byte(strings.Join(lines, "\n")), 0644)
}

// trackerCells splits a pipe-delimited tracker row into its raw cells.
// For a row like "| 431 | ... | notes |" the result is:
// index 0 = "" (before leading pipe), 1 = Number, 2 = Date, 3 = Company,
// 4 = Role, 5 = Score, 6 = Status, 7 = PDF, 8 = Report, 9 = Notes,
// 10 = Applied Date, 11 = Channel, 12 = Furthest Stage, 13 = Rejection Reason,
// 14 = "" (after trailing pipe). Whitespace inside each cell is preserved.
func trackerCells(line string) []string {
	return strings.Split(line, "|")
}

const (
	statusCellIndex      = 6
	appliedDateCellIndex = 10
)

// fillAppliedDate writes date into an empty Applied Date cell. A recorded date
// is never overwritten, and a legacy row without outcome columns is left as-is.
func fillAppliedDate(line, date string) string {
	cells := trackerCells(line)
	if len(cells) <= appliedDateCellIndex+1 || strings.TrimSpace(cells[appliedDateCellIndex]) != "" {
		return line
	}
	cells[appliedDateCellIndex] = " " + date + " "
	return strings.Join(cells, "|")
}

// rowMatches reports whether a tracker row identifies the given application.
// The tracker number (column 1) is the stable primary key and is always
// present; the report number is only a legacy fallback for rows whose number
// could not be parsed.
func rowMatches(line string, app model.CareerApplication) bool {
	cells := trackerCells(line)
	if len(cells) <= statusCellIndex {
		return false
	}
	if app.Number > 0 {
		if n, err := strconv.Atoi(strings.TrimSpace(cells[1])); err == nil {
			return n == app.Number
		}
	}
	if app.ReportNumber != "" {
		return strings.Contains(line, fmt.Sprintf("[%s]", app.ReportNumber))
	}
	return false
}

// setStatusCell rewrites only the status cell of a tracker row, preserving the
// cell's surrounding whitespace so the table stays aligned. It never touches
// any other column, so status-like text in the company, role, or notes cells
// cannot be corrupted. Returns false if the row has no status cell.
func setStatusCell(line, newStatus string) (string, bool) {
	cells := trackerCells(line)
	if len(cells) <= statusCellIndex {
		return line, false
	}
	old := cells[statusCellIndex]
	trimmed := strings.TrimSpace(old)
	lead := old[:strings.Index(old, trimmed)]
	if trimmed == "" {
		// Empty status cell: keep one space of padding on each side.
		lead = " "
		cells[statusCellIndex] = lead + newStatus + " "
		return strings.Join(cells, "|"), true
	}
	trail := old[strings.Index(old, trimmed)+len(trimmed):]
	cells[statusCellIndex] = lead + newStatus + trail
	return strings.Join(cells, "|"), true
}

// cleanTableCell removes trailing pipes and whitespace from a table cell value.
func cleanTableCell(s string) string {
	s = strings.TrimSpace(s)
	s = strings.TrimRight(s, "|")
	return strings.TrimSpace(s)
}

// StatusPriority returns the sort priority for a status (lower = higher priority).
func StatusPriority(status string) int {
	switch NormalizeStatus(status) {
	case "interview":
		return 0
	case "offer":
		return 1
	case "responded":
		return 2
	case "applied":
		return 3
	case "evaluated":
		return 4
	case "fetched":
		return 5
	case "skipped-location":
		return 6
	case "skip":
		return 7
	case "rejected":
		return 8
	case "discarded":
		return 9
	case "expired":
		return 10
	default:
		return 11
	}
}

// pruneProtectedStatuses lists statuses the bulk prune must never touch:
// rows already terminal or rows the user has committed to acting on.
var pruneProtectedStatuses = map[string]bool{
	"applied":   true,
	"responded": true,
	"interview": true,
	"offer":     true,
	"rejected":  true,
	"discarded": true,
	"expired":   true,
	"skip":      true,
}

// AppsBelowScore returns the applications eligible for a bulk prune at the given
// score threshold: rows carrying a real score strictly below the threshold that
// are not in a committed or terminal state. Unscored rows (Fetched,
// Skipped-Location) parse to a zero score and are excluded.
func AppsBelowScore(apps []model.CareerApplication, threshold float64) []model.CareerApplication {
	var out []model.CareerApplication
	for _, app := range apps {
		if app.Score <= 0 || app.Score >= threshold {
			continue
		}
		if pruneProtectedStatuses[NormalizeStatus(app.Status)] {
			continue
		}
		out = append(out, app)
	}
	return out
}

// ComputeProgressMetrics computes progress-oriented analytics from applications.
func ComputeProgressMetrics(apps []model.CareerApplication) model.ProgressMetrics {
	pm := model.ProgressMetrics{}

	// Count by normalized status
	statusCounts := make(map[string]int)
	var totalScore float64
	var scored int

	for _, app := range apps {
		norm := NormalizeStatus(app.Status)
		statusCounts[norm]++

		if app.Score > 0 {
			totalScore += app.Score
			scored++
			if app.Score > pm.TopScore {
				pm.TopScore = app.Score
			}
		}

		if norm == "offer" {
			pm.TotalOffers++
		}
		if norm != "skip" && norm != "rejected" && norm != "discarded" && norm != "expired" {
			pm.ActiveApps++
		}
	}

	if scored > 0 {
		pm.AvgScore = totalScore / float64(scored)
	}

	// Funnel: each stage counts all apps that reached at least that stage.
	// An app in "interview" has passed through evaluated -> applied -> responded -> interview.
	total := len(apps)
	applied := statusCounts["applied"] + statusCounts["responded"] + statusCounts["interview"] + statusCounts["offer"] + statusCounts["rejected"]
	responded := statusCounts["responded"] + statusCounts["interview"] + statusCounts["offer"]
	interview := statusCounts["interview"] + statusCounts["offer"]
	offer := statusCounts["offer"]

	pm.FunnelStages = []model.FunnelStage{
		{Label: "Evaluated", Count: total, Pct: 100.0},
		{Label: "Applied", Count: applied, Pct: safePct(applied, total)},
		{Label: "Responded", Count: responded, Pct: safePct(responded, applied)},
		{Label: "Interview", Count: interview, Pct: safePct(interview, applied)},
		{Label: "Offer", Count: offer, Pct: safePct(offer, applied)},
	}

	// Rates (relative to applied)
	if applied > 0 {
		pm.ResponseRate = float64(responded) / float64(applied) * 100
		pm.InterviewRate = float64(interview) / float64(applied) * 100
		pm.OfferRate = float64(offer) / float64(applied) * 100
	}

	// Score distribution
	buckets := [5]int{} // 0: 4.5-5.0, 1: 4.0-4.4, 2: 3.5-3.9, 3: 3.0-3.4, 4: <3.0
	for _, app := range apps {
		if app.Score <= 0 {
			continue
		}
		switch {
		case app.Score >= 4.5:
			buckets[0]++
		case app.Score >= 4.0:
			buckets[1]++
		case app.Score >= 3.5:
			buckets[2]++
		case app.Score >= 3.0:
			buckets[3]++
		default:
			buckets[4]++
		}
	}
	pm.ScoreBuckets = []model.ScoreBucket{
		{Label: "4.5-5.0", Count: buckets[0]},
		{Label: "4.0-4.4", Count: buckets[1]},
		{Label: "3.5-3.9", Count: buckets[2]},
		{Label: "3.0-3.4", Count: buckets[3]},
		{Label: "  <3.0", Count: buckets[4]},
	}

	// Weekly activity: group by ISO week from Date field, show last 8 weeks.
	weekCounts := make(map[string]int)
	for _, app := range apps {
		if app.Date == "" {
			continue
		}
		t, err := time.Parse("2006-01-02", app.Date)
		if err != nil {
			continue
		}
		year, week := t.ISOWeek()
		key := fmt.Sprintf("%d-W%02d", year, week)
		weekCounts[key]++
	}

	// Sort weeks and take last 8
	var weeks []string
	for w := range weekCounts {
		weeks = append(weeks, w)
	}
	sort.Strings(weeks)
	if len(weeks) > 8 {
		weeks = weeks[len(weeks)-8:]
	}

	for _, w := range weeks {
		pm.WeeklyActivity = append(pm.WeeklyActivity, model.WeekActivity{
			Week:  w,
			Count: weekCounts[w],
		})
	}

	return pm
}

// ScanOutputCVsByNum scans output/customized-cvs/ and returns a set of 3-digit
// report numbers that already have a generated CV PDF on disk.
func ScanOutputCVsByNum(careerOpsPath string) map[string]bool {
	return scanOutputByNumSuffix(careerOpsPath, "-cv.pdf")
}

// ScanOutputReviewsByNum scans output/customized-cvs/ and returns a set of
// report numbers that have a pending CV review JSON on disk *and* the generated
// -cv.md it reviews. A review whose -cv.md sibling is gone cannot be opened (the
// fact-check screen shows the CV, and finalize renders it to PDF), so it is
// excluded — the row must be re-tailored (`t`) rather than showing a dead
// "Review" badge that Enter refuses to open.
func ScanOutputReviewsByNum(careerOpsPath string) map[string]bool {
	outDir := paths.Output(careerOpsPath, "customized-cvs")
	entries, err := os.ReadDir(outDir)
	if err != nil {
		return nil
	}
	haveCV := make(map[string]bool)
	for _, e := range entries {
		if name := e.Name(); strings.HasSuffix(name, "-cv.md") {
			haveCV[strings.TrimSuffix(name, "-cv.md")] = true
		}
	}
	result := make(map[string]bool)
	for _, e := range entries {
		name := e.Name()
		if !strings.HasSuffix(name, "-cv-review.json") {
			continue
		}
		if !haveCV[strings.TrimSuffix(name, "-cv-review.json")] {
			continue
		}
		if num := LeadingNum(name); num != "" {
			result[num] = true
		}
	}
	return result
}

// LeadingNum returns the zero-padded numeric prefix of a report/JD/CV filename
// like "1085-zyte-…md" → "1085". The career-ops NUM is a 3+ digit sequence
// (lib/next-num.mjs), so we take the full leading run of digits: a fixed
// name[:3] silently truncates "1085" to "108" and breaks every NUM ≥ 1000.
// Returns "" when fewer than 3 leading digits are present.
func LeadingNum(name string) string {
	base := filepath.Base(name)
	i := 0
	for i < len(base) && base[i] >= '0' && base[i] <= '9' {
		i++
	}
	if i < 3 {
		return ""
	}
	return base[:i]
}

// CustomizedCVBase returns the "{NUM}-{slug}" artifact base shared by an app's
// generated CV files (…-cv.md, …-cv-review.json, …-trace.json) by locating the
// …-cv.md file in output/customized-cvs/. Unlike reconstructing the slug from
// data/jds/{NUM}-*.md, this survives deletion of the source JD — which the
// generated artifacts do not depend on. Returns "" when no generated CV exists
// for num.
func CustomizedCVBase(careerOpsPath, num string) string {
	outDir := paths.Output(careerOpsPath, "customized-cvs")
	entries, err := os.ReadDir(outDir)
	if err != nil {
		return ""
	}
	prefix := num + "-"
	for _, e := range entries {
		name := e.Name()
		if strings.HasPrefix(name, prefix) && strings.HasSuffix(name, "-cv.md") {
			return strings.TrimSuffix(name, "-cv.md")
		}
	}
	return ""
}

func scanOutputByNumSuffix(careerOpsPath, suffix string) map[string]bool {
	outDir := paths.Output(careerOpsPath, "customized-cvs")
	entries, err := os.ReadDir(outDir)
	if err != nil {
		return nil
	}
	result := make(map[string]bool)
	for _, e := range entries {
		name := e.Name()
		if !strings.HasSuffix(name, suffix) {
			continue
		}
		if num := LeadingNum(name); num != "" {
			result[num] = true
		}
	}
	return result
}

// CleanupDiscardedFiles removes the JD file and any CV html for the given app.
// Returns the list of deleted file paths (empty if nothing was found).
func CleanupDiscardedFiles(careerOpsPath string, app model.CareerApplication) []string {
	if app.ReportNumber == "" {
		return nil
	}
	num := app.ReportNumber
	if len(num) < 3 {
		num = fmt.Sprintf("%03s", num)
	}
	prefix := num + "-"

	var deleted []string

	jdsDir := paths.Data(careerOpsPath, "jds")
	if entries, err := os.ReadDir(jdsDir); err == nil {
		for _, e := range entries {
			name := e.Name()
			if strings.HasPrefix(name, prefix) && (strings.HasSuffix(name, ".md") || strings.HasSuffix(name, ".txt")) {
				p := filepath.Join(jdsDir, name)
				if os.Remove(p) == nil {
					deleted = append(deleted, p)
				}
			}
		}
	}

	outDir := paths.Output(careerOpsPath, "customized-cvs")
	if entries, err := os.ReadDir(outDir); err == nil {
		for _, e := range entries {
			name := e.Name()
			if !strings.HasPrefix(name, prefix) {
				continue
			}
			if strings.HasSuffix(name, "-cv.md") || strings.HasSuffix(name, "-cv.pdf") || strings.HasSuffix(name, "-cv-review.json") {
				p := filepath.Join(outDir, name)
				if os.Remove(p) == nil {
					deleted = append(deleted, p)
				}
			}
		}
	}

	return deleted
}

// safePct returns the percentage of part/whole, or 0 if whole is 0.
func safePct(part, whole int) float64 {
	if whole == 0 {
		return 0
	}
	return float64(part) / float64(whole) * 100
}
