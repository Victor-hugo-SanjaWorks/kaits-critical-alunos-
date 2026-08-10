require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const { getCriticalStudents } = require('./src/analyzer');
const { syncStatus, runFullSync } = require('./src/sync');

const app = express();
const PORT = process.env.PORT || 4000;
const DATA_DIR = process.env.DATA_DIR || './data';

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Retrieve list of critical students
app.get('/api/criticos', (req, res) => {
    try {
        const result = getCriticalStudents(DATA_DIR);
        res.json({ sucesso: "1", ...result });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: `Falha ao processar alunos críticos: ${error.message}` });
    }
});

// Start background synchronization (READ-ONLY)
app.post('/api/sync/start', (req, res) => {
    const token = req.body.token || process.env.KAITS_TOKEN;
    if (!token) {
        return res.status(400).json({ error: 'Token da API não configurado ou enviado.' });
    }

    if (syncStatus.isSyncing) {
        return res.json({ sucesso: "1", msg: "Sincronização já está em andamento." });
    }

    // Launch in background
    runFullSync(token, DATA_DIR).catch(err => {
        console.error("[Sync Fatal Error]:", err);
    });

    res.json({ sucesso: "1", msg: "Sincronização iniciada." });
});

// Check current sync status
app.get('/api/sync/status', (req, res) => {
    res.json(syncStatus);
});

// Retrieve current configurations
app.get('/api/config', (req, res) => {
    // Avoid reading all 30k files just for config
    res.json({
        port: PORT,
        dataDir: DATA_DIR,
        tokenConfigured: !!(process.env.KAITS_TOKEN),
        tokenLast4: process.env.KAITS_TOKEN ? process.env.KAITS_TOKEN.slice(-4) : 'nenhum',
        hasContacts: true // simplificado para evitar travamento
    });
});

// Update token dynamically in memory
app.post('/api/config', (req, res) => {
    const { token } = req.body;
    if (token) {
        process.env.KAITS_TOKEN = token;
        return res.json({ sucesso: "1", msg: "Token atualizado com sucesso no servidor." });
    }
    res.status(400).json({ error: "Token inválido ou não informado." });
});

const fs = require('fs');

// Automation Endpoints
const AUTOMATIONS_FILE = path.join(DATA_DIR, 'automations.json');

// Ensure automations file exists or migrate old config
function getAutomations() {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(AUTOMATIONS_FILE)) {
        try {
            return JSON.parse(fs.readFileSync(AUTOMATIONS_FILE, 'utf8'));
        } catch(e) {
            console.error("Erro ao ler automations.json", e);
        }
    } else {
        // Tentar migrar a config antiga
        const oldConfigFile = path.join(DATA_DIR, 'config_wa.json');
        if (fs.existsSync(oldConfigFile)) {
            try {
                const oldConfig = JSON.parse(fs.readFileSync(oldConfigFile, 'utf8'));
                const migrated = [{
                    id: Date.now().toString(),
                    name: "Automação Padrão (Legada)",
                    active: true,
                    ...oldConfig
                }];
                fs.writeFileSync(AUTOMATIONS_FILE, JSON.stringify(migrated, null, 2), 'utf8');
                return migrated;
            } catch(e) {}
        }
    }
    return [];
}

function saveAutomations(automations) {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(AUTOMATIONS_FILE, JSON.stringify(automations, null, 2), 'utf8');
    // Notify cron service
    const cronService = require('./src/cronJob');
    cronService.reloadConfig();
}

app.get('/api/automations', (req, res) => {
    res.json(getAutomations());
});

app.post('/api/automations', (req, res) => {
    const data = req.body;
    if (!data.template || !data.name) {
        return res.status(400).json({ error: "Nome e Template são obrigatórios." });
    }
    
    const newAutomation = {
        id: Date.now().toString(),
        name: data.name,
        active: data.active !== undefined ? data.active : true,
        template: data.template,
        templateSemResponsavel: data.templateSemResponsavel || "",
        templatesByAbsence: data.templatesByAbsence || {},
        minAbsences: parseInt(data.minAbsences) || 2,
        maxAbsences: parseInt(data.maxAbsences) || 99,
        turma: data.turma || "",
        turno: data.turno || "",
        cronTime: data.cronTime || "19:00",
        targetDate: data.targetDate || "hoje",
        coordPhone: data.coordPhone || "",
        delayMinutes: parseInt(data.delayMinutes) || 10
    };
    
    const automations = getAutomations();
    automations.push(newAutomation);
    saveAutomations(automations);
    
    res.json({ sucesso: "1", msg: "Automação criada com sucesso.", automation: newAutomation });
});

app.put('/api/automations/:id', (req, res) => {
    const automations = getAutomations();
    const index = automations.findIndex(a => a.id === req.params.id);
    
    if (index === -1) return res.status(404).json({ error: "Automação não encontrada." });
    
    const data = req.body;
    automations[index] = {
        ...automations[index],
        name: data.name !== undefined ? data.name : automations[index].name,
        active: data.active !== undefined ? data.active : automations[index].active,
        template: data.template !== undefined ? data.template : automations[index].template,
        templateSemResponsavel: data.templateSemResponsavel !== undefined ? data.templateSemResponsavel : automations[index].templateSemResponsavel,
        templatesByAbsence: data.templatesByAbsence !== undefined ? data.templatesByAbsence : automations[index].templatesByAbsence,
        minAbsences: data.minAbsences !== undefined ? parseInt(data.minAbsences) : automations[index].minAbsences,
        maxAbsences: data.maxAbsences !== undefined ? parseInt(data.maxAbsences) : automations[index].maxAbsences,
        turma: data.turma !== undefined ? data.turma : automations[index].turma,
        turno: data.turno !== undefined ? data.turno : automations[index].turno,
        cronTime: data.cronTime !== undefined ? data.cronTime : automations[index].cronTime,
        targetDate: data.targetDate !== undefined ? data.targetDate : automations[index].targetDate,
        coordPhone: data.coordPhone !== undefined ? data.coordPhone : automations[index].coordPhone,
        delayMinutes: data.delayMinutes !== undefined ? parseInt(data.delayMinutes) : automations[index].delayMinutes
    };
    
    saveAutomations(automations);
    res.json({ sucesso: "1", msg: "Automação atualizada com sucesso.", automation: automations[index] });
});

app.delete('/api/automations/:id', (req, res) => {
    let automations = getAutomations();
    const initialLength = automations.length;
    automations = automations.filter(a => a.id !== req.params.id);
    
    if (automations.length === initialLength) {
        return res.status(404).json({ error: "Automação não encontrada." });
    }
    
    saveAutomations(automations);
    res.json({ sucesso: "1", msg: "Automação removida com sucesso." });
});

// Helper for date and turn parsing for export preview
function getDateString(offsetDays = 0) {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
}
function getTurnoFromTurma(turmaNome) {
    if (!turmaNome) return 'desconhecido';
    const match = turmaNome.match(/(\d{1,2})h(\d{2})/);
    if (match) {
        const hour = parseInt(match[1], 10);
        if (hour < 12) return 'manha';
        if (hour < 18) return 'tarde';
        return 'noite';
    }
    return 'desconhecido';
}

// Export CSV Preview Endpoint
app.get('/api/export-preview', (req, res) => {
    try {
        const result = getCriticalStudents(DATA_DIR);
        const criticalStudents = result.criticos || [];
        
        const minAbs = parseInt(req.query.minAbsences) || 2;
        const maxAbs = parseInt(req.query.maxAbsences) || 99;
        const targetTurma = req.query.turma !== undefined ? req.query.turma : "";
        const targetTurno = req.query.turno !== undefined ? req.query.turno : "";
        const targetDateSelection = req.query.targetDate || "hoje";

        const dateHoje = getDateString(0);
        const dateOntem = getDateString(-1);
        
        let csvContent = '\uFEFF'; // BOM para Excel
        csvContent += "Nome,Contato,Telefone,Faltas,Turma,Status de Envio\n";
        
        for (const s of criticalStudents) {
            let status = "ENVIARIA";
            
            if (!s.telefone) {
                status = "NÃO ENVIARIA: Sem Telefone";
            } else if (targetTurma !== "" && s.ultimaTurma !== targetTurma) {
                status = `NÃO ENVIARIA: Turma não é ${targetTurma}`;
            } else if (targetTurno !== "" && getTurnoFromTurma(s.ultimaTurma) !== targetTurno) {
                status = `NÃO ENVIARIA: Turno não é ${targetTurno}`;
            } else if (s.faltasConsecutivas < minAbs || s.faltasConsecutivas > maxAbs) {
                status = `NÃO ENVIARIA: Faltas (${s.faltasConsecutivas}) fora da regra (${minAbs}-${maxAbs})`;
            } else {
                let targetDate = "";
                if (targetDateSelection === "hoje") targetDate = dateHoje;
                if (targetDateSelection === "ontem") targetDate = dateOntem;
                
                const cleanDate = s.ultimaDataFalta ? s.ultimaDataFalta.replace(/'/g, '') : "";
                
                if (targetDate !== "" && targetDateSelection !== "ambas" && cleanDate !== targetDate) {
                    status = `NÃO ENVIARIA: Última falta não foi ${targetDateSelection}`;
                }
            }
            
            const nomeEscapado = `"${s.nomeCompleto.replace(/"/g, '""')}"`;
            const turmaEscapada = `"${s.ultimaTurma.replace(/"/g, '""')}"`;
            const contatoEscapado = `"${(s.nomeContato || s.nomeCompleto).replace(/"/g, '""')}"`;

            csvContent += `${nomeEscapado},${contatoEscapado},${s.telefone || "Sem telefone"},${s.faltasConsecutivas},${turmaEscapada},"${status}"\n`;
        }
        
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="previa_envios_whatsapp.csv"');
        res.send(csvContent);
    } catch (e) {
        console.error("Erro ao gerar preview", e);
        res.status(500).send("Erro ao gerar preview.");
    }
});

// (Save WhatsApp config route was removed in favor of /api/automations PUT/POST)

// Import WhatsApp Service
const whatsappService = require('./src/whatsappService');

// ──────────────────────────────────────────────────────────────────────────────
// Dispatch Logs (wa_log.json) Endpoints
// ──────────────────────────────────────────────────────────────────────────────
const LOG_FILE = path.join(DATA_DIR, 'wa_log.json');

function getLogs() {
    if (!fs.existsSync(LOG_FILE)) return [];
    try { return JSON.parse(fs.readFileSync(LOG_FILE, 'utf8')); } catch(e) { return []; }
}

function saveLogs(logs) {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(LOG_FILE, JSON.stringify(logs, null, 2), 'utf8');
}

// GET  /api/whatsapp/logs  — list all dispatch records
app.get('/api/whatsapp/logs', (req, res) => {
    res.json(getLogs().reverse()); // newest first
});

// POST /api/whatsapp/logs  — manually register a dispatch record
app.post('/api/whatsapp/logs', (req, res) => {
    const { contactName, phoneNumber, studentId, note } = req.body;
    if (!contactName && !phoneNumber) {
        return res.status(400).json({ error: 'Nome ou telefone são obrigatórios.' });
    }
    const logs = getLogs();
    const entry = {
        date: new Date().toISOString(),
        contactName: contactName || '',
        phoneNumber: phoneNumber || '',
        studentId: studentId || 'MANUAL',
        note: note || ''
    };
    logs.push(entry);
    saveLogs(logs);
    res.json({ sucesso: '1', msg: 'Disparo registrado com sucesso.', log: entry });
});

// PUT  /api/whatsapp/logs/:index  — edit a log entry (note field)
app.put('/api/whatsapp/logs/:index', (req, res) => {
    const logs = getLogs();
    const idx = parseInt(req.params.index, 10);
    if (isNaN(idx) || idx < 0 || idx >= logs.length)
        return res.status(404).json({ error: 'Registro não encontrado.' });
    const { note, contactName, phoneNumber } = req.body;
    if (note      !== undefined) logs[idx].note        = note;
    if (contactName !== undefined) logs[idx].contactName = contactName;
    if (phoneNumber !== undefined) logs[idx].phoneNumber = phoneNumber;
    saveLogs(logs);
    res.json({ sucesso: '1', msg: 'Registro atualizado.', log: logs[idx] });
});

// DELETE /api/whatsapp/logs/:index  — remove a log entry
app.delete('/api/whatsapp/logs/:index', (req, res) => {
    const logs = getLogs();
    const idx = parseInt(req.params.index, 10);
    if (isNaN(idx) || idx < 0 || idx >= logs.length)
        return res.status(404).json({ error: 'Registro não encontrado.' });
    logs.splice(idx, 1);
    saveLogs(logs);
    res.json({ sucesso: '1', msg: 'Registro removido.' });
});

// DELETE /api/whatsapp/logs  — clear ALL logs
app.delete('/api/whatsapp/logs', (req, res) => {
    saveLogs([]);
    res.json({ sucesso: '1', msg: 'Histórico de disparos limpo.' });
});

// Start Bulk Sending Queue
app.post('/api/whatsapp/send-bulk', (req, res) => {
    const { targetStudents, template } = req.body;
    
    if (!targetStudents || !Array.isArray(targetStudents) || targetStudents.length === 0) {
        return res.status(400).json({ error: "Nenhum aluno fornecido para envio." });
    }

    if (!template) {
        return res.status(400).json({ error: "Template de mensagem ausente." });
    }

    const added = whatsappService.addBulkToQueue(targetStudents, template);
    res.json({ 
        sucesso: "1", 
        msg: `${added} envios adicionados à fila. Os disparos ocorrerão com 10 a 15 minutos de intervalo.`,
        addedCount: added 
    });
});

// Check Queue Status
app.get('/api/whatsapp/queue-status', (req, res) => {
    res.json(whatsappService.getQueueStatus());
});

// Start CRON Service
const cronService = require('./src/cronJob');
cronService.startCron();

app.listen(PORT, () => {
    console.log(`[OK] Analisador de Alunos Críticos rodando na porta ${PORT}`);
    console.log(`[INFO] Lendo dados do diretório: ${DATA_DIR}`);
});
