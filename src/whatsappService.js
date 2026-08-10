const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || './data';
const QUEUE_FILE = path.join(DATA_DIR, 'wa_queue.json');
const LOG_FILE = path.join(DATA_DIR, 'wa_log.json');

// Spintax Parser: "{Olá|Oi|E aí} {nome}" -> escolhe aleatoriamente
function parseSpintax(text) {
    let result = text;
    let matches;
    const regex = /\{([^{}]+)\}/g;
    
    // Processa apenas se tiver '|' indicando que é um grupo spintax (não processa {nome})
    while ((matches = regex.exec(result)) !== null) {
        if (matches[1].includes('|')) {
            const options = matches[1].split('|');
            const randomOption = options[Math.floor(Math.random() * options.length)];
            result = result.substring(0, matches.index) + randomOption + result.substring(matches.index + matches[0].length);
            regex.lastIndex = 0; 
        }
    }
    return result;
}

class WhatsAppService {
    constructor() {
        this.queue = [];
        this.isProcessing = false;
        this.loadQueue();
    }

    loadQueue() {
        if (fs.existsSync(QUEUE_FILE)) {
            try {
                this.queue = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
            } catch (e) {
                console.error("Erro ao ler fila do WhatsApp", e);
                this.queue = [];
            }
        }
    }

    saveQueue() {
        if (!fs.existsSync(DATA_DIR)) {
            fs.mkdirSync(DATA_DIR, { recursive: true });
        }
        fs.writeFileSync(QUEUE_FILE, JSON.stringify(this.queue, null, 2), 'utf8');
    }

    logSend(phoneNumber, studentId) {
        let logs = [];
        if (fs.existsSync(LOG_FILE)) {
            try {
                logs = JSON.parse(fs.readFileSync(LOG_FILE, 'utf8'));
            } catch (e) {}
        }
        logs.push({
            date: new Date().toISOString(),
            phoneNumber,
            studentId
        });
        fs.writeFileSync(LOG_FILE, JSON.stringify(logs, null, 2), 'utf8');
    }

    hasBeenSentRecently(studentId) {
        if (!fs.existsSync(LOG_FILE)) return false;
        try {
            const logs = JSON.parse(fs.readFileSync(LOG_FILE, 'utf8'));
            const now = new Date();
            const recent = logs.find(log => {
                if (log.studentId !== studentId) return false;
                const logDate = new Date(log.date);
                const diffMs = now - logDate;
                // Reduzido de 24h para 12h para permitir envio no dia seguinte
                return diffMs < 12 * 60 * 60 * 1000; 
            });
            return !!recent;
        } catch (e) {
            return false;
        }
    }

    addBulkToQueue(studentsData, templateTextOrConfig) {
        let added = 0;
        for (const student of studentsData) {
            // Verifica se o aluno tem telefone válido e não foi contatado nas últimas 24h
            if (student.rawTelefone && !this.hasBeenSentRecently(student.idMatric) && !this.queue.some(q => q.studentId === student.idMatric)) {

                const alunoFirstName = student.nome.split(' ')[0];
                // {nome} se refere a quem vai LER a mensagem: o responsável quando existir,
                // senão o próprio aluno (fallback). {aluno} é sempre o nome do aluno.
                const firstWordName = student.nomeContato ? student.nomeContato.split(' ')[0] : alunoFirstName;
                const cleanLastDate = student.ultimaDataFalta.replace(/'/g, '');
                const dParts = cleanLastDate.split('-');
                const fLastDate = dParts.length === 3 ? `${dParts[2]}/${dParts[1]}/${dParts[0]}` : cleanLastDate;

                // Resolve message template dynamically based on student's absences
                let templateText = "";
                if (typeof templateTextOrConfig === 'string') {
                    templateText = templateTextOrConfig;
                } else if (templateTextOrConfig && typeof templateTextOrConfig === 'object') {
                    const absCount = student.faltasConsecutivas.toString();

                    // Se a quantidade de faltas for maior ou igual a 5, tenta pegar o template de 5 se existir
                    const resolvedAbsCount = (student.faltasConsecutivas >= 5 && templateTextOrConfig.templatesByAbsence && templateTextOrConfig.templatesByAbsence["5"]) ? "5" : absCount;

                    if (templateTextOrConfig.templatesByAbsence && templateTextOrConfig.templatesByAbsence[resolvedAbsCount]) {
                        templateText = templateTextOrConfig.templatesByAbsence[resolvedAbsCount];
                    } else {
                        templateText = templateTextOrConfig.template || "";
                    }

                    // Quando a mensagem vai direto para o aluno (sem responsável cadastrado),
                    // um template escrito como "seu filho {aluno}..." não faz sentido. Se a
                    // automação tiver um template específico para esse caso, usa ele.
                    if (!student.isResponsavel && templateTextOrConfig.templateSemResponsavel) {
                        templateText = templateTextOrConfig.templateSemResponsavel;
                    }
                }

                let messageText = templateText
                    .replace(/{nome}/g, firstWordName)
                    .replace(/{aluno}/g, alunoFirstName)
                    .replace(/{faltas}/g, student.faltasConsecutivas)
                    .replace(/{aula}/g, fLastDate)
                    .replace(/{turma}/g, student.ultimaTurma)
                    .replace(/{curriculo}/g, student.ultimoCurriculo);

                this.queue.push({
                    studentId: student.idMatric,
                    studentName: student.nome,
                    contactName: student.nomeContato || student.nome,
                    isResponsavel: !!student.isResponsavel,
                    idadeAluno: student.idade !== undefined ? student.idade : null,
                    motivoContato: student.motivoContato || '',
                    phoneNumber: student.rawTelefone.replace(/\D/g, ''), // apenas números
                    messageTemplate: messageText,
                    addedAt: new Date().toISOString()
                });
                added++;
            }
        }
        this.saveQueue();
        if (!this.isProcessing) {
            this.processQueue();
        }
        return added;
    }

    addCoordinationReport(coordPhone, reportText) {
        if (!coordPhone || !reportText) return 0;
        
        this.queue.push({
            studentId: "COORD_REPORT",
            contactName: "Coordenação",
            phoneNumber: coordPhone.replace(/\D/g, ''),
            messageTemplate: reportText,
            addedAt: new Date().toISOString()
        });
        
        this.saveQueue();
        if (!this.isProcessing) {
            this.processQueue();
        }
        return 1;
    }

    async processQueue() {
        if (this.queue.length === 0) {
            this.isProcessing = false;
            return;
        }

        this.isProcessing = true;
        const task = this.queue[0]; 

        const apiUrl = process.env.WA_API_URL;
        const apiToken = process.env.WA_API_TOKEN;

        if (!apiUrl || !apiToken) {
            console.error("[WhatsApp] API URL ou Token não configurado no .env!");
            this.isProcessing = false;
            return;
        }

        const finalMessage = parseSpintax(task.messageTemplate);

        // LOG TEMPORÁRIO DE VALIDAÇÃO — remover após confirmar em produção que o
        // destinatário/telefone/aluno batem corretamente.
        console.log(`[WhatsApp][DEBUG] destinatário=${task.contactName} (${task.isResponsavel ? 'responsável' : 'aluno'}) telefone=${task.phoneNumber} aluno=${task.studentName} idade=${task.idadeAluno ?? 'desconhecida'} motivo="${task.motivoContato}"`);

        const payload = {
            textContent: finalMessage,
            fileContent: "",
            sendNow: true,
            type: "texto",
            sendDate: 0,
            phoneNumber: task.phoneNumber,
            contactName: task.contactName,
            contactEmail: "",
            menu: {
                txtButton: "",
                options: [],
                txtFooter: ""
            }
        };

        try {
            console.log(`[WhatsApp] Enviando mensagem para ${task.contactName} (${task.phoneNumber})...`);
            
            // fetch() já é suportado nativamente no Node 18+
            const response = await fetch(apiUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiToken}`,
                    'token': apiToken // enviando nos dois lugares pra garantir dependendo da API
                },
                body: JSON.stringify(payload)
            });

            if (response.ok) {
                console.log(`[WhatsApp] Sucesso no envio para ${task.contactName}`);
                this.logSend(task.phoneNumber, task.studentId);
            } else {
                console.error(`[WhatsApp] Falha no envio para ${task.contactName}. Status: ${response.status}`);
            }
        } catch (error) {
            console.error(`[WhatsApp] Erro de rede ao enviar para ${task.contactName}:`, error.message);
        }

        // Remove da fila
        this.queue.shift();
        this.saveQueue();

        if (this.queue.length > 0) {
            let delayMinutes = 10;
            const configFile = path.join(DATA_DIR, 'config_wa.json');
            if (fs.existsSync(configFile)) {
                try {
                    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
                    if (config.delayMinutes) {
                        delayMinutes = parseInt(config.delayMinutes, 10);
                    }
                } catch(e) {}
            }
            
            // Randomiza levemente (+/- 10%) para evitar bloqueios do Meta
            const baseDelay = delayMinutes * 60 * 1000;
            const variation = baseDelay * 0.1;
            const delay = Math.floor(baseDelay - variation + Math.random() * (variation * 2));
            
            console.log(`[WhatsApp] Aguardando ~${delayMinutes} minutos antes da próxima mensagem...`);
            setTimeout(() => this.processQueue(), delay);
        } else {
            console.log("[WhatsApp] Fila de envios concluída.");
            this.isProcessing = false;
        }
    }

    getQueueStatus() {
        return {
            isProcessing: this.isProcessing,
            queueLength: this.queue.length,
            nextTask: this.queue.length > 0 ? this.queue[0] : null,
            // Retorna os nomes e telefones para exibir na interface
            queuedStudents: this.queue.map(q => ({
                name: q.contactName,
                phone: q.phoneNumber,
                addedAt: q.addedAt
            }))
        };
    }
}

const whatsappService = new WhatsAppService();

// Inicia automaticamente caso o node inicie com itens na fila
setTimeout(() => {
    if (whatsappService.queue.length > 0 && !whatsappService.isProcessing) {
        whatsappService.processQueue();
    }
}, 5000);

module.exports = whatsappService;
