import { Injectable } from '@nestjs/common';
import axios from 'axios';
import { PrismaService } from '../prisma/prisma.service';
import { GoogleGenAI, Type, Schema } from '@google/genai';
const pdf = require('pdf-parse');

@Injectable()
export class ClientesService {
  constructor(private readonly prisma: PrismaService) {}

  findAll() {
    return this.prisma.dBCliente.findMany({
      include: {
        postos_de_trabalho: {
          include: {
            alocacoes: {
              include: { colab: true }
            }
          }
        }
      }
    });
  }

  createSimplificado(data: { nome_razao: string, telefone?: string, cidade?: string }) {
    return this.prisma.dBCliente.create({
      data: {
        nome_razao: data.nome_razao,
        telefone: data.telefone || null,
        cidade: data.cidade || null,
        cep: '00000-000', // valores default para não quebrar constraints
        endereco: 'Endereço não informado',
        status: 'AVULSO'
      }
    });
  }

  private parseNullableFloat(v: any): number | null {
    if (v === undefined || v === null || String(v).trim() === '') return null;
    const n = Number(String(v).replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  }

  private parseNullableInt(v: any): number | null {
    if (v === undefined || v === null || String(v).trim() === '') return null;
    const n = parseInt(String(v), 10);
    return Number.isFinite(n) ? n : null;
  }

  async geocodificarEndereco(data: {
    endereco?: string;
    numero?: string;
    bairro?: string;
    cidade?: string;
    uf?: string;
    cep?: string;
  }) {
    const queries: string[] = [];
    const logradouroNumero = [data.endereco, data.numero].filter(Boolean).join(', ');
    if (logradouroNumero && data.cidade) {
      queries.push([logradouroNumero, data.bairro, data.cidade, data.uf, 'Brasil'].filter(Boolean).join(', '));
      queries.push([logradouroNumero, data.cidade, data.uf, 'Brasil'].filter(Boolean).join(', '));
    }
    if (data.endereco && data.cidade) {
      queries.push([data.endereco, data.cidade, data.uf, 'Brasil'].filter(Boolean).join(', '));
    }
    if (data.cep) {
      const cepLimpo = data.cep.replace(/\D/g, '');
      if (cepLimpo.length === 8) {
        queries.push([`${cepLimpo.slice(0, 5)}-${cepLimpo.slice(5)}`, data.cidade, data.uf, 'Brasil'].filter(Boolean).join(', '));
      }
    }

    for (const q of queries) {
      try {
        const res = await axios.get('https://nominatim.openstreetmap.org/search', {
          params: { q, format: 'json', limit: 1, countrycodes: 'br' },
          headers: { 'User-Agent': 'AlpiSerra-Ocorrencias/1.0' },
          timeout: 8000,
        });
        if (Array.isArray(res.data) && res.data.length > 0) {
          const hit = res.data[0];
          return {
            encontrado: true,
            latitude: Number(parseFloat(hit.lat).toFixed(6)),
            longitude: Number(parseFloat(hit.lon).toFixed(6)),
            display_name: hit.display_name,
          };
        }
      } catch {
        // tenta próxima variação de endereço
      }
    }

    return { encontrado: false, latitude: null, longitude: null, display_name: null };
  }

  update(id: string, data: any) {
    const {
      id: _id,
      postos_de_trabalho,
      servicos_extras,
      usuarios,
      descontos,
      criado_em,
      atualizado_em,
      ocorrencias,
      ...clienteData
    } = data;

    if (clienteData.nome_razao !== undefined) {
      const trimmedNome = String(clienteData.nome_razao || '').trim();
      if (!trimmedNome) {
        delete clienteData.nome_razao;
      } else {
        clienteData.nome_razao = trimmedNome;
      }
    }

    if (clienteData.latitude !== undefined) {
      clienteData.latitude = this.parseNullableFloat(clienteData.latitude);
    }
    if (clienteData.longitude !== undefined) {
      clienteData.longitude = this.parseNullableFloat(clienteData.longitude);
    }
    if (clienteData.raio_cerca_metros !== undefined) {
      clienteData.raio_cerca_metros = this.parseNullableInt(clienteData.raio_cerca_metros) ?? 200;
    }

    return this.prisma.dBCliente.update({
      where: { id },
      data: clienteData
    });
  }

  async previewContract(file: Express.Multer.File) {
    const pdfData = await pdf(file.buffer);
    const text = pdfData.text;

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    
    const responseSchema: Schema = {
      type: Type.OBJECT,
      properties: {
        razao_social: { type: Type.STRING },
        cnpj: { type: Type.STRING },
        endereco: { type: Type.STRING },
        responsavel: { type: Type.STRING },
        telefone: { type: Type.STRING },
        cep: { type: Type.STRING },
        numero: { type: Type.STRING },
        complemento: { type: Type.STRING },
        bairro: { type: Type.STRING },
        cidade: { type: Type.STRING },
        uf: { type: Type.STRING },
        observacao: { type: Type.STRING, description: 'Escopo do trabalho resumido' },
        empresa_contratada: { type: Type.STRING, description: 'FALCAO ou MACHADO' },
        postos_de_trabalho: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              funcao: { type: Type.STRING, description: 'L para Limpeza, P para Porteiro, E para Encarregado, S para Supervisor, M para Manutenção, J para Jardinagem' },
              turno: { type: Type.STRING, description: 'D para Diurno, N para Noturno' },
              descricao_detalhada: { type: Type.STRING, description: 'O que vier escrito como detalhe da escala, ex: "Posto de segunda a sábado com 7h e 20 min", "12x26 diurno", etc. Nulo se não houver.' },
              escala_tipo: { type: Type.STRING, description: 'A para 12x36, B para 44hs 6x1, C para 44hs 5x2, ou string Parcial caso seja diferente' },
              quantidade: { type: Type.INTEGER, description: 'Quantidade de postos' },
              cobertura_tipo: { type: Type.STRING, description: 'Se escala B ou C: FIXO (cobre dom/feriado com posto extra), REVEZAMENTO (trabalha dom/fer, folga na semana), ou NENHUMA. Nulo se não se aplicar.' }
            }
          }
        }
      }
    };

    const prompt = `Extraia os dados deste contrato de prestação de serviços.
Texto do contrato:
${text}

Retorne um JSON com os dados do cliente e os postos de trabalho. 
Identifique a razão social (ou nome principal do contratante) no campo razao_social.
No campo empresa_contratada, coloque 'FALCAO' se o contratado for FALCAO PAIVA ou AGENTS. Coloque 'MACHADO' se for MACHADO SOLUCOES.
Para cada posto de trabalho, identifique a função, turno, escala, quantidade solicitada e extraia a descrição exata da escala no campo descricao_detalhada (ex: "Posto de 2ª a Sábado com folgas aos domingos"). Se a escala for 6x1 (B) ou 5x2 (C), identifique o cobertura_tipo: "FIXO" se exigir folguista para domingos e feriados, "REVEZAMENTO" se a pessoa trabalha domingo/feriado e folga na semana, ou "NENHUMA" se não houver cobertura.
`;

    let result;
    const modelName = 'gemini-2.5-flash';
    try {
      result = await ai.models.generateContent({
        model: modelName,
        contents: prompt,
        config: { responseMimeType: 'application/json', responseSchema: responseSchema }
      });
    } catch (error: any) {
      console.warn('First attempt failed, waiting 3s and retrying with ' + modelName + '...', error.message);
      await new Promise(resolve => setTimeout(resolve, 3000));
      
      try {
        result = await ai.models.generateContent({
          model: modelName,
          contents: prompt,
          config: { responseMimeType: 'application/json', responseSchema: responseSchema }
        });
      } catch (err2: any) {
        console.warn('Second attempt failed, waiting 5s and trying ' + modelName + ' again...', err2.message);
        await new Promise(resolve => setTimeout(resolve, 5000));
        result = await ai.models.generateContent({
          model: modelName,
          contents: prompt,
          config: { responseMimeType: 'application/json', responseSchema: responseSchema }
        });
      }
    }

    const data = JSON.parse(result.text || '{}');
    
    // Tratamento para não retornar null
    const sanitizeStr = (val: any) => val && String(val).toLowerCase() !== "null" ? String(val).trim() : "";
    
    data.razao_social = sanitizeStr(data.razao_social);
    data.cnpj = sanitizeStr(data.cnpj);
    data.endereco = sanitizeStr(data.endereco);
    data.responsavel = sanitizeStr(data.responsavel);
    data.telefone = sanitizeStr(data.telefone);
    data.cep = sanitizeStr(data.cep);
    data.numero = sanitizeStr(data.numero);
    data.complemento = sanitizeStr(data.complemento);
    data.bairro = sanitizeStr(data.bairro);
    data.cidade = sanitizeStr(data.cidade);
    data.uf = sanitizeStr(data.uf);
    data.observacao = sanitizeStr(data.observacao);

    const mapFuncao: Record<string, string> = {
      'L': 'Limpeza', 'P': 'Porteiro', 'E': 'Encarregado', 'S': 'Supervisor', 'M': 'Manutenção', 'J': 'Jardinagem'
    };

    if (data.postos_de_trabalho) {
      data.postos_de_trabalho = data.postos_de_trabalho.map((posto: any) => ({
        ...posto,
        funcao_nome: mapFuncao[posto.funcao] || 'Limpeza',
        funcao_codigo: posto.funcao || 'L'
      }));
    }

    return data;
  }

  async createManual(data: any) {
    const prefix = data.empresa === 'MACHADO' ? 'MC' : 'FC';
    
    const lastClient = await this.prisma.dBCliente.findFirst({
      where: { codigo: { startsWith: prefix } },
      orderBy: { codigo: 'desc' }
    });

    let nextNumber = 1;
    if (lastClient && lastClient.codigo) {
      const match = lastClient.codigo.match(/\d+$/);
      if (match) nextNumber = parseInt(match[0], 10) + 1;
    }
    const newCodigo = `${prefix}${String(nextNumber).padStart(3, '0')}`;

    const nomeApresentacao = (data.nome_razao || data.razao_social || 'Desconhecido').trim();
    const razaoSocial = (data.razao_social || data.nome_razao || '').trim();

    return this.prisma.dBCliente.create({
      data: {
        codigo: newCodigo,
        nome_razao: nomeApresentacao,
        razao_social: razaoSocial,
        cnpj: data.cnpj || "",
        endereco: data.endereco || "",
        responsavel: data.responsavel || "",
        telefone: data.telefone || "",
        cep: data.cep || "",
        numero: data.numero || "",
        complemento: data.complemento || "",
        bairro: data.bairro || "",
        cidade: data.cidade || "",
        uf: data.uf || "",
        observacao: data.observacao || "",
        latitude: this.parseNullableFloat(data.latitude),
        longitude: this.parseNullableFloat(data.longitude),
        raio_cerca_metros: this.parseNullableInt(data.raio_cerca_metros) ?? 200,
        status: 'Ativo'
      }
    });
  }

  async createPostoManual(clienteId: string, data: any) {
    return this.prisma.postoDeTrabalho.create({
      data: {
        cliente_id: clienteId,
        codigo: data.codigo,
        descricao_escala: data.descricao_escala || null,
        tipo_escala: data.tipo_escala || null,
        funcao: data.funcao || null,
        horas_diarias: data.horas_diarias || null,
        horario_entrada: data.horario_entrada || null,
        horario_saida: data.horario_saida || null,
        tolerancia_minutos: this.parseNullableInt(data.tolerancia_minutos) ?? 15,
        dias_semana: data.dias_semana || null,
        latitude: this.parseNullableFloat(data.latitude),
        longitude: this.parseNullableFloat(data.longitude),
        raio_cerca_metros: this.parseNullableInt(data.raio_cerca_metros),
        exige_nr32: data.exige_nr32 === true || String(data.exige_nr32) === 'true',
        exige_nr35: data.exige_nr35 === true || String(data.exige_nr35) === 'true',
        status: data.status || 'Ativo',
        tipo_cobertura: data.tipo_cobertura || null,
        par_impar: data.par_impar || null,
        cobertura_de: data.cobertura_de || null
      }
    });
  }

  async updatePosto(id: string, data: any) {
    return this.prisma.postoDeTrabalho.update({
      where: { id },
      data: {
        codigo: data.codigo,
        descricao_escala: data.descricao_escala !== undefined ? (data.descricao_escala || null) : undefined,
        tipo_escala: data.tipo_escala !== undefined ? (data.tipo_escala || null) : undefined,
        funcao: data.funcao !== undefined ? (data.funcao || null) : undefined,
        horas_diarias: data.horas_diarias !== undefined ? (data.horas_diarias || null) : undefined,
        horario_entrada: data.horario_entrada !== undefined ? (data.horario_entrada || null) : undefined,
        horario_saida: data.horario_saida !== undefined ? (data.horario_saida || null) : undefined,
        tolerancia_minutos: data.tolerancia_minutos !== undefined ? (this.parseNullableInt(data.tolerancia_minutos) ?? 15) : undefined,
        dias_semana: data.dias_semana !== undefined ? (data.dias_semana || null) : undefined,
        latitude: data.latitude !== undefined ? this.parseNullableFloat(data.latitude) : undefined,
        longitude: data.longitude !== undefined ? this.parseNullableFloat(data.longitude) : undefined,
        raio_cerca_metros: data.raio_cerca_metros !== undefined ? this.parseNullableInt(data.raio_cerca_metros) : undefined,
        exige_nr32: data.exige_nr32 !== undefined ? (data.exige_nr32 === true || String(data.exige_nr32) === 'true') : undefined,
        exige_nr35: data.exige_nr35 !== undefined ? (data.exige_nr35 === true || String(data.exige_nr35) === 'true') : undefined,
        status: data.status,
        tipo_cobertura: data.tipo_cobertura !== undefined ? (data.tipo_cobertura || null) : undefined,
        par_impar: data.par_impar !== undefined ? (data.par_impar || null) : undefined,
        cobertura_de: data.cobertura_de !== undefined ? (data.cobertura_de || null) : undefined,
        data_base_escala_12x36: data.data_base_escala_12x36 !== undefined ? (data.data_base_escala_12x36 || null) : undefined,
      }
    });
  }

  async confirmContract(data: any) {
    const prefix = data.empresa_contratada === 'MACHADO' ? 'MC' : 'FC';
    
    const lastClient = await this.prisma.dBCliente.findFirst({
      where: { codigo: { startsWith: prefix } },
      orderBy: { codigo: 'desc' }
    });

    let nextNumber = 1;
    if (lastClient && lastClient.codigo) {
      const match = lastClient.codigo.match(/\d+$/);
      if (match) nextNumber = parseInt(match[0], 10) + 1;
    }
    const newCodigo = `${prefix}${String(nextNumber).padStart(3, '0')}`;

    const postosParaInserir = [];
    if (data.postos_de_trabalho) {
      for (const posto of data.postos_de_trabalho) {
        const funcaoChar = posto.funcao_codigo || 'L';
        const turnoChar = posto.turno || 'D';
        const isParcial = !['A', 'B', 'C'].includes(posto.escala_tipo);
        const escalaChar = isParcial ? 'D' : posto.escala_tipo;
        const tipoChar = '-';
        
        for (let i = 1; i <= (posto.quantidade || 1); i++) {
          const sequencia = posto.quantidade === 1 ? 'U' : String(i);
          const codigoPosto = `${newCodigo} - ${funcaoChar}${turnoChar}${tipoChar}${escalaChar}/${sequencia}`;
          let tipoCobertura = posto.cobertura_tipo && ['FIXO', 'REVEZAMENTO'].includes(posto.cobertura_tipo.toUpperCase()) ? posto.cobertura_tipo.toUpperCase() : 'NENHUMA';
          if (tipoCobertura === 'REVEZAMENTO') tipoCobertura = 'FOLGA_SEMANA';
          
          let tipoEscalaReal = null;
          if (posto.escala_tipo === 'A') tipoEscalaReal = '12x36';
          else if (posto.escala_tipo === 'B') tipoEscalaReal = '6x1';
          else if (posto.escala_tipo === 'C') tipoEscalaReal = '5x2';
          else tipoEscalaReal = posto.escala_tipo || null;

          postosParaInserir.push({
            codigo: codigoPosto,
            funcao: posto.funcao_nome || 'Limpeza',
            descricao_escala: posto.descricao_detalhada || (posto.turno === "D" ? "Diurno" : "Noturno"),
            tipo_escala: tipoEscalaReal,
            exige_nr32: false,
            exige_nr35: false,
            tipo_cobertura: tipoCobertura,
            par_impar: null,
          });

          if (tipoCobertura === 'FIXO') {
             postosParaInserir.push({
                codigo: `${codigoPosto}-DOM`,
                funcao: (posto.funcao_nome || 'Limpeza') + ' (Cobertura)',
                descricao_escala: posto.descricao_detalhada || (posto.turno === "D" ? "Diurno" : "Noturno"),
                tipo_escala: 'Cobertura',
                exige_nr32: false,
                exige_nr35: false,
                tipo_cobertura: 'NENHUMA',
                cobertura_de: 'DOMINGO',
                par_impar: null
             });
             postosParaInserir.push({
                codigo: `${codigoPosto}-FER`,
                funcao: (posto.funcao_nome || 'Limpeza') + ' (Cobertura)',
                descricao_escala: posto.descricao_detalhada || (posto.turno === "D" ? "Diurno" : "Noturno"),
                tipo_escala: 'Cobertura',
                exige_nr32: false,
                exige_nr35: false,
                tipo_cobertura: 'NENHUMA',
                cobertura_de: 'FERIADO',
                par_impar: null
             });
          }
        }
      }
    }

    const nomeApresentacao = (data.nome_razao || data.razao_social || 'Desconhecido').trim();
    const razaoSocial = (data.razao_social || data.nome_razao || '').trim();

    const novoCliente = await this.prisma.dBCliente.create({
      data: {
        codigo: newCodigo,
        nome_razao: nomeApresentacao,
        razao_social: razaoSocial,
        cnpj: data.cnpj || "",
        endereco: data.endereco || "",
        responsavel: data.responsavel || "",
        telefone: data.telefone || "",
        cep: data.cep || "",
        numero: data.numero || "",
        complemento: data.complemento || "",
        bairro: data.bairro || "",
        cidade: data.cidade || "",
        uf: data.uf || "",
        observacao: data.observacao || "",
        status: 'Ativo',
        postos_de_trabalho: {
          create: postosParaInserir
        }
      },
      include: {
        postos_de_trabalho: true
      }
    });

    return novoCliente;
  }
}
