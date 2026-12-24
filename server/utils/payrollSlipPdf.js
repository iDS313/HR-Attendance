const PDFDocument = require("pdfkit");

const currency = (value) =>
  Number(value || 0).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

const formatDate = (value) => {
  if (!value) return "—";
  const date = new Date(`${String(value).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (part) => String(part).padStart(2, "0");
  return `${pad(date.getUTCDate())}-${pad(date.getUTCMonth() + 1)}-${date.getUTCFullYear()}`;
};

const buildPayrollSlipPdf = ({ payroll, employee, organization, departmentName, taxDetails, details }) =>
  new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 40 });
    const chunks = [];

    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const monthName = new Intl.DateTimeFormat("en-IN", {
      month: "long",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(Number(payroll.mp_year), Number(payroll.mp_month) - 1, 1)));
    const earnings = details.filter((item) => String(item.mpd_component_type).toUpperCase() === "EARNING");
    const deductions = details.filter((item) => String(item.mpd_component_type).toUpperCase() === "DEDUCTION");
    const maxRows = Math.max(earnings.length, deductions.length, 1);
    const employeeName = [employee.pr_first_name, employee.pr_last_name].filter(Boolean).join(" ");

    const info = (label, value, x, y, width) => {
      doc.font("Helvetica").fontSize(9).fillColor("#475569").text(label, x, y, { width: 92 });
      doc.font("Helvetica-Bold").fontSize(9).fillColor("#0f172a").text(value || "—", x + 96, y, { width: width - 96 });
    };

    doc.font("Helvetica-Bold").fontSize(19).fillColor("#1a2550").text("iDiligence Solution Pvt Ltd.", { align: "center" });
    doc.moveDown(0.35);
    doc.font("Helvetica-Bold").fontSize(13).fillColor("#0f172a").text(`Pay Slip - ${monthName} ${payroll.mp_year}`, { align: "center" });
    doc.moveDown(0.7);

    const infoTop = doc.y;
    const colWidth = pageWidth / 2;
    info("Name", employeeName, 40, infoTop, colWidth);
    info("Employee ID", organization?.or_emp_id, 40, infoTop + 16, colWidth);
    info("Joining Date", formatDate(organization?.or_joining_date), 40, infoTop + 32, colWidth);
    info("Pay Period", `${formatDate(payroll.mp_from_date)} - ${formatDate(payroll.mp_to_date)}`, 40 + colWidth, infoTop, colWidth);
    info("Pay Days", currency(payroll.mp_paid_days), 40 + colWidth, infoTop + 16, colWidth);
    info("Department", departmentName || organization?.or_department_id, 40 + colWidth, infoTop + 32, colWidth);
    info("PAN", taxDetails?.etd_pan_number, 40, infoTop + 48, colWidth);
    info("UAN", taxDetails?.etd_uan_number, 40 + colWidth, infoTop + 48, colWidth);
    info("Bank Name", payroll.mp_bank_name, 40, infoTop + 64, colWidth);
    info("Account No.", payroll.mp_account_number, 40 + colWidth, infoTop + 64, colWidth);
    info("Transfer Date", formatDate(payroll.mp_payment_date), 40, infoTop + 80, colWidth);
    doc.y = infoTop + 104;
    doc.moveTo(40, doc.y).lineTo(40 + pageWidth, doc.y).strokeColor("#1e293b").stroke();
    doc.moveDown(0.7);

    const tableTop = doc.y;
    const halfWidth = pageWidth / 2;
    const drawTableHeader = (top) => {
      doc.rect(40, top, pageWidth, 20).fillAndStroke("#f1f5f9", "#1e293b");
      doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(9);
      doc.text("Earnings", 46, top + 5, { width: halfWidth - 12 });
      doc.text("Deductions", 46 + halfWidth, top + 5, { width: halfWidth - 12 });
      doc.moveTo(40 + halfWidth, top).lineTo(40 + halfWidth, top + 20).strokeColor("#1e293b").stroke();
    };

    drawTableHeader(tableTop);
    let y = tableTop + 20;
    for (let index = 0; index < maxRows; index += 1) {
      if (y > doc.page.height - 100) {
        doc.addPage();
        y = 40;
        drawTableHeader(y);
        y += 20;
      }

      const earning = earnings[index];
      const deduction = deductions[index];
      const rowHeight = 18;
      doc.rect(40, y, pageWidth, rowHeight).strokeColor("#cbd5e1").stroke();
      doc.moveTo(40 + halfWidth, y).lineTo(40 + halfWidth, y + rowHeight).strokeColor("#cbd5e1").stroke();
      doc.font("Helvetica").fontSize(8).fillColor("#0f172a");
      if (earning) {
        doc.text(earning.mpd_component_name || "—", 46, y + 5, { width: halfWidth - 94, height: 10, ellipsis: true });
        doc.text(currency(earning.mpd_final_amount), 46 + halfWidth - 84, y + 5, { width: 78, align: "right" });
      }
      if (deduction) {
        doc.text(deduction.mpd_component_name || "—", 46 + halfWidth, y + 5, { width: halfWidth - 94, height: 10, ellipsis: true });
        doc.text(currency(deduction.mpd_final_amount), 46 + pageWidth - 84, y + 5, { width: 78, align: "right" });
      }
      y += rowHeight;
    }

    const totalsTop = y;
    doc.rect(40, totalsTop, pageWidth, 36).fillAndStroke("#f1f5f9", "#1e293b");
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#0f172a");
    doc.text(`Total Earnings: INR ${currency(payroll.mp_total_earnings)}`, 46, totalsTop + 6, { width: halfWidth - 8 });
    doc.text(`Total Deductions: INR ${currency(payroll.mp_total_deductions)}`, 46 + halfWidth, totalsTop + 6, { width: halfWidth - 8 });
    doc.text(`Net Salary: INR ${currency(payroll.mp_net_salary)}`, 46, totalsTop + 21, { width: pageWidth - 12, align: "right" });

    doc.moveDown(3);
    doc.font("Helvetica").fontSize(8).fillColor("#64748b")
      .text("This is a computer-generated salary slip and does not require a signature.", { align: "center" });
    doc.end();
  });

module.exports = buildPayrollSlipPdf;
