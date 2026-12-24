import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnauthorizedException,
  forwardRef,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../prisma/prisma.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';

const REGRAS_PADRAO = [
  {
    codigo: 'CHECKIN_NO_HORARIO',
    titulo: 'Check-in no Posto (No Horário)',
    descricao: 'Chegada confirmada dentro da cerca geográfica e dentro da tolerância do turno.',
    pontos: 10,
  },
  {
    codigo: 'CHECKIN_ATRASO_AVISADO',
    titulo: 'Check-in após Atraso Avisado',
    descricao: 'Chegada confirmada após informar atraso previamente pelo aplicativo.',
    pontos: 5,
  },
  {
    codigo: 'AVISO_ATRASO',
    titulo: 'Aviso Antecipado de Atraso',
    descricao: 'Colaborador comunicou previamente o atraso pelo Clube AlpiSerra.',
    pontos: 3,
  },
  {
    codigo: 'AVISO_AUSENCIA_7_DIAS',
    titulo: 'Ausência Avisada com 7+ Dias',
    descricao: 'Falta apontada com antecedência mínima de 7 dias — sem perda de pontos.',
    pontos: 0,
  },
  {
    codigo: 'FALTA_SEM_AVISO',
    titulo: 'Falta sem Justificativa e sem Aviso',
    descricao: 'Ausência registrada sem justificativa aceita e sem aviso prévio de 7 dias.',
    pontos: -20,
  },
  {
    codigo: 'PREMIO_BIMESTRE_BONUS',
    titulo: 'Bônus Funcionário do Bimestre',
    descricao: 'Pontuação extra acumulada para o ranking de Funcionário do Ano.',
    pontos: 50,
  },
];

@Injectable()
export class ClubeService implements OnModuleInit {
  private readonly logger = new Logger(ClubeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    @Inject(forwardRef(() => WhatsappService))
    private readonly whatsappService: WhatsappService,
  ) {}

  async onModuleInit() {
    try {
      await this.getOrCreateConfig();
      for (const regra of REGRAS_PADRAO) {
        await this.prisma.regraPontuacao.upsert({
          where: { codigo: regra.codigo },
          update: {},
          create: regra,
        });
      }
      this.logger.log('Clube AlpiSerra inicializado (configuração e regras padrão verificadas).');
    } catch (e: any) {
      this.logger.warn(`Inicialização do Clube adiada (banco ainda não migrado?): ${e.message}`);
    }
  }

  // =========================================================================
  // HELPERS DE DATA (HORÁRIO DE BRASÍLIA), CPF E GEOLOCALIZAÇÃO
  // =========================================================================

  private normalizeCpf(cpf: string): string {
    return String(cpf || '').replace(/\D/g, '');
  }

  private getBrazilNowParts(baseDate: Date = new Date()) {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    const parts = formatter.formatToParts(baseDate);
    const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
    const year = parseInt(get('year'), 10);
    const month = parseInt(get('month'), 10);
    const day = parseInt(get('day'), 10);
    const hour = parseInt(get('hour'), 10) % 24;
    const minute = parseInt(get('minute'), 10);
    const data_ref = `${get('year')}-${get('month')}-${get('day')}`;
    const bimestre = Math.ceil(month / 2); // 1..6
    const diaSemanaIndex = new Date(Date.UTC(year, month - 1, day, 12, 0, 0)).getUTCDay();
    const diasMap = ['DOM', 'SEG', 'TER', 'QUA', 'QUI', 'SEX', 'SAB'];
    return {
      year,
      month,
      day,
      hour,
      minute,
      totalMinutes: hour * 60 + minute,
      data_ref,
      bimestre,
      diaSemana: diasMap[diaSemanaIndex],
    };
  }

  private parseDataRefToDate(dataRef: string): Date {
    const [y, m, d] = dataRef.split('-').map(Number);
    return new Date(Date.UTC(y, (m || 1) - 1, d || 1, 12, 0, 0));
  }

  private parseTimeToMinutes(hhmm?: string | null): number | null {
    if (!hhmm) return null;
    const match = String(hhmm).match(/^(\d{1,2}):(\d{2})/);
    if (!match) return null;
    const h = parseInt(match[1], 10);
    const m = parseInt(match[2], 10);
    if (h < 0 || h > 23 || m < 0 || m > 59) return null;
    return h * 60 + m;
  }

  private diffDays(fromRef: string, toRef: string): number {
    const d1 = this.parseDataRefToDate(fromRef).getTime();
    const d2 = this.parseDataRefToDate(toRef).getTime();
    return Math.round((d2 - d1) / (1000 * 60 * 60 * 24));
  }

  private calcularDistanciaMetros(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6371000; // raio da Terra em metros
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return Math.round(R * c);
  }

  private isColabAtivo(statusCadastro?: string | null): boolean {
    if (!statusCadastro) return true; // se não preenchido, trata como ativo
    const norm = statusCadastro.trim().toLowerCase();
    return norm === 'ativo' || norm === 'ativa';
  }

  private async findColabByCpf(cpfRaw: string) {
    const cpfDigits = this.normalizeCpf(cpfRaw);
    if (cpfDigits.length !== 11) {
      throw new BadRequestException('Informe um CPF válido com 11 dígitos.');
    }

    // Busca comparando dígitos (suporta CPF salvo com ou sem pontuação no DBColab)
    const cpfFormatado = `${cpfDigits.slice(0, 3)}.${cpfDigits.slice(3, 6)}.${cpfDigits.slice(6, 9)}-${cpfDigits.slice(9)}`;
    const candidates = await this.prisma.dBColab.findMany({
      where: {
        OR: [{ cpf: cpfDigits }, { cpf: cpfFormatado }, { cpf: { contains: cpfDigits.slice(0, 6) } }],
      },
      include: {
        alocacoes: {
          include: {
            posto: {
              include: { cliente: true },
            },
          },
        },
      },
    });

    const match = candidates.find((c) => this.normalizeCpf(c.cpf || '') === cpfDigits);
    return match || null;
  }

  async getOrCreateConfig() {
    let config = await this.prisma.configuracaoClube.findUnique({ where: { id: 'default' } });
    if (!config) {
      config = await this.prisma.configuracaoClube.create({
        data: { id: 'default', campanha_30_ativa: false },
      });
    }
    return config;
  }

  async registrarLancamentoPonto(params: {
    colabId: string;
    regraCodigo: string;
    referenciaData: string;
    descricaoExtra?: string;
    origemId?: string;
    evitarDuplicadoPorOrigem?: boolean;
    pontosOverride?: number;
  }) {
    const regra = await this.prisma.regraPontuacao.findUnique({
      where: { codigo: params.regraCodigo },
    });

    if (!regra || !regra.ativo) {
      return null;
    }

    if (params.evitarDuplicadoPorOrigem && params.origemId) {
      const existente = await this.prisma.lancamentoPonto.findFirst({
        where: {
          colab_id: params.colabId,
          regra_codigo: params.regraCodigo,
          origem_id: params.origemId,
        },
      });
      if (existente) return existente;
    }

    const [anoStr, mesStr] = params.referenciaData.split('-');
    const ano = parseInt(anoStr, 10);
    const mes = parseInt(mesStr, 10);
    const bimestre = Math.ceil(mes / 2);

    return this.prisma.lancamentoPonto.create({
      data: {
        colab_id: params.colabId,
        regra_codigo: regra.codigo,
        pontos: params.pontosOverride !== undefined ? params.pontosOverride : regra.pontos,
        referencia_data: params.referenciaData,
        bimestre,
        ano,
        descricao: params.descricaoExtra ? `${regra.titulo} — ${params.descricaoExtra}` : regra.titulo,
        origem_id: params.origemId || null,
      },
    });
  }

  // =========================================================================
  // AUTENTICAÇÃO DO COLABORADOR (CPF + SENHA NO 1º ACESSO)
  // =========================================================================

  async verificarCpf(cpfRaw: string) {
    const colab = await this.findColabByCpf(cpfRaw);
    if (!colab) {
      throw new NotFoundException('CPF não encontrado na base da AlpiSerra. Procure o RH.');
    }
    if (!this.isColabAtivo(colab.status_cadastro)) {
      throw new ForbiddenException('Cadastro inativo. Apenas colaboradores ativos podem acessar o Clube AlpiSerra.');
    }

    const config = await this.getOrCreateConfig();
    const inscritosCampanha = await this.prisma.dBColab.count({
      where: { clube_numero_inscricao: { not: null } },
    });
    const vagasRestantes = Math.max(0, config.campanha_30_limite - inscritosCampanha);

    const primeiroPosto = colab.alocacoes?.[0]?.posto;

    return {
      elegivel: true,
      ja_cadastrado: Boolean(colab.clube_ativo && colab.clube_senha_hash),
      nome: colab.nome,
      primeiro_nome: colab.nome.split(' ')[0],
      posto_principal: primeiroPosto
        ? `${primeiroPosto.cliente?.nome_razao || ''} — ${primeiroPosto.codigo}`.trim()
        : colab.localizacao || 'A definir',
      modo_teste: !config.campanha_30_ativa,
      campanha_30_ativa: config.campanha_30_ativa,
      vagas_restantes_30: config.campanha_30_ativa ? vagasRestantes : null,
    };
  }

  async primeiroAcesso(cpfRaw: string, senha: string, aceiteTermos: boolean) {
    if (!aceiteTermos) {
      throw new BadRequestException('É necessário aceitar os termos do Clube AlpiSerra para continuar.');
    }
    if (!senha || String(senha).trim().length < 4) {
      throw new BadRequestException('Crie uma senha com pelo menos 4 caracteres.');
    }

    const colab = await this.findColabByCpf(cpfRaw);
    if (!colab) {
      throw new NotFoundException('CPF não encontrado na base da AlpiSerra.');
    }
    if (!this.isColabAtivo(colab.status_cadastro)) {
      throw new ForbiddenException('Apenas colaboradores ativos podem se cadastrar no Clube AlpiSerra.');
    }
    if (colab.clube_ativo && colab.clube_senha_hash) {
      throw new BadRequestException('Este CPF já possui cadastro no Clube. Faça login com sua senha.');
    }

    const senhaHash = await bcrypt.hash(String(senha).trim(), 10);
    const config = await this.getOrCreateConfig();
    const agora = new Date();

    // Transação para garantir contagem exata e segura dos 30 primeiros quando a campanha estiver ATIVA
    const resultado = await this.prisma.$transaction(async (tx) => {
      let numeroInscricao: number | null = null;
      let voucherCriado: any = null;

      if (config.campanha_30_ativa) {
        const totalInscritos = await tx.dBColab.count({
          where: { clube_numero_inscricao: { not: null } },
        });
        if (totalInscritos < config.campanha_30_limite) {
          numeroInscricao = totalInscritos + 1;
          const validoAte = new Date(agora);
          validoAte.setMonth(validoAte.getMonth() + config.campanha_30_validade_meses);

          voucherCriado = await tx.voucherFolga.create({
            data: {
              colab_id: colab.id,
              tipo: 'PRIMEIROS_30',
              numero_inscricao: numeroInscricao,
              emitido_em: agora,
              valido_ate: validoAte,
              antecedencia_min_dias: config.campanha_30_antecedencia_dias,
              status: 'DISPONIVEL',
            },
          });
        }
      }

      const updated = await tx.dBColab.update({
        where: { id: colab.id },
        data: {
          clube_senha_hash: senhaHash,
          clube_ativo: true,
          clube_cadastrado_em: agora,
          clube_aceite_termos_em: agora,
          clube_numero_inscricao: numeroInscricao,
        },
      });

      return { updated, numeroInscricao, voucherCriado };
    });

    const token = this.jwtService.sign(
      {
        sub: colab.id,
        cpf: this.normalizeCpf(colab.cpf || cpfRaw),
        nome: colab.nome,
        role: 'COLAB_CLUBE',
      },
      { secret: process.env.JWT_SECRET || 'super-secret-key', expiresIn: '30d' },
    );

    return {
      access_token: token,
      modo_teste: !config.campanha_30_ativa,
      ganhou_voucher_30: Boolean(resultado.voucherCriado),
      numero_inscricao: resultado.numeroInscricao,
      voucher: resultado.voucherCriado,
      colab: {
        id: colab.id,
        nome: colab.nome,
        cpf: colab.cpf,
      },
    };
  }

  async loginColab(cpfRaw: string, senha: string) {
    const colab = await this.findColabByCpf(cpfRaw);
    if (!colab || !colab.clube_ativo || !colab.clube_senha_hash) {
      throw new UnauthorizedException('CPF ou senha inválidos (ou primeiro acesso ainda não realizado).');
    }
    if (!this.isColabAtivo(colab.status_cadastro)) {
      throw new ForbiddenException('Seu cadastro não está ativo no momento.');
    }

    const ok = await bcrypt.compare(String(senha || ''), colab.clube_senha_hash);
    if (!ok) {
      throw new UnauthorizedException('CPF ou senha inválidos.');
    }

    const token = this.jwtService.sign(
      {
        sub: colab.id,
        cpf: this.normalizeCpf(colab.cpf || cpfRaw),
        nome: colab.nome,
        role: 'COLAB_CLUBE',
      },
      { secret: process.env.JWT_SECRET || 'super-secret-key', expiresIn: '30d' },
    );

    return {
      access_token: token,
      colab: {
        id: colab.id,
        nome: colab.nome,
        cpf: colab.cpf,
        clube_numero_inscricao: colab.clube_numero_inscricao,
      },
    };
  }

  // =========================================================================
  // ÁREA DO COLABORADOR (HOME, CHECK-IN GPS, ATRASO, AUSÊNCIA 7D+, PONTOS, VOUCHERS)
  // =========================================================================

  async getPerfilColab(colabId: string) {
    const colab = await this.prisma.dBColab.findUnique({
      where: { id: colabId },
      include: {
        alocacoes: {
          include: {
            posto: { include: { cliente: true } },
          },
        },
        vouchers_folga: {
          orderBy: { emitido_em: 'desc' },
        },
      },
    });

    if (!colab) throw new NotFoundException('Colaborador não encontrado.');

    const config = await this.getOrCreateConfig();
    const now = this.getBrazilNowParts();

    const presencasHoje = await this.prisma.presencaPosto.findMany({
      where: {
        data_ref: now.data_ref,
        OR: [{ colab_previsto_id: colabId }, { colab_presente_id: colabId }],
      },
      include: { posto: { include: { cliente: true } } },
    });

    const pontosAno = await this.prisma.lancamentoPonto.findMany({
      where: { colab_id: colabId, ano: now.year },
    });

    const saldoAnual = pontosAno.reduce((acc, item) => acc + item.pontos, 0);
    const saldoBimestre = pontosAno
      .filter((item) => item.bimestre === now.bimestre)
      .reduce((acc, item) => acc + item.pontos, 0);

    const postos = colab.alocacoes
      .filter((a) => a.posto && a.posto.status !== 'Inativo')
      .map((a) => {
        const p = a.posto;
        const c = p.cliente;
        const lat = p.latitude ?? c?.latitude ?? null;
        const lng = p.longitude ?? c?.longitude ?? null;
        const raio = p.raio_cerca_metros ?? c?.raio_cerca_metros ?? 200;
        const presenca = presencasHoje.find((pr) => pr.posto_id === p.id) || null;
        return {
          id: p.id,
          codigo: p.codigo,
          funcao: p.funcao || colab.categoria_cargo || 'Operacional',
          tipo_escala: p.tipo_escala,
          descricao_escala: p.descricao_escala,
          horario_entrada: p.horario_entrada,
          horario_saida: p.horario_saida,
          tolerancia_minutos: p.tolerancia_minutos ?? 15,
          dias_semana: p.dias_semana,
          cliente_id: c?.id,
          cliente_nome: c?.nome_razao || 'Cliente',
          gps_configurado: lat !== null && lng !== null,
          raio_cerca_metros: raio,
          presenca_hoje: presenca,
        };
      });

    return {
      colab: {
        id: colab.id,
        nome: colab.nome,
        primeiro_nome: colab.nome.split(' ')[0],
        cpf: colab.cpf,
        cargo: colab.categoria_cargo,
        clube_numero_inscricao: colab.clube_numero_inscricao,
        clube_cadastrado_em: colab.clube_cadastrado_em,
      },
      modo_teste: !config.campanha_30_ativa,
      data_hoje: now.data_ref,
      bimestre_atual: now.bimestre,
      ano_atual: now.year,
      pontuacao: {
        bimestre: saldoBimestre,
        meta_bimestre: config.meta_pontos_bimestre,
        anual: saldoAnual,
      },
      postos,
      vouchers_disponiveis: colab.vouchers_folga.filter((v) => v.status === 'DISPONIVEL').length,
      vouchers: colab.vouchers_folga,
    };
  }

  private async resolvePostoDoColab(colabId: string, postoId?: string) {
    const alocacoes = await this.prisma.alocacao.findMany({
      where: { colab_id: colabId },
      include: { posto: { include: { cliente: true } } },
    });

    if (postoId) {
      const found = alocacoes.find((a) => a.posto_id === postoId)?.posto;
      if (found) return found;
      const postoAvulso = await this.prisma.postoDeTrabalho.findUnique({
        where: { id: postoId },
        include: { cliente: true },
      });
      if (postoAvulso) return postoAvulso;
    }

    const ativo = alocacoes.find((a) => a.posto && a.posto.status !== 'Inativo')?.posto || alocacoes[0]?.posto;
    if (!ativo) {
      throw new BadRequestException('Nenhum posto de trabalho alocado para o seu cadastro. Procure o supervisor.');
    }
    return ativo;
  }

  async realizarCheckin(
    colabId: string,
    body: { posto_id?: string; latitude?: number; longitude?: number; precisao_gps?: number; observacao?: string },
  ) {
    const posto = await this.resolvePostoDoColab(colabId, body.posto_id);
    const now = this.getBrazilNowParts();
    const config = await this.getOrCreateConfig();

    const existente = await this.prisma.presencaPosto.findUnique({
      where: { posto_id_data_ref: { posto_id: posto.id, data_ref: now.data_ref } },
    });

    if (existente && existente.colab_presente_id === colabId && ['PRESENTE', 'PRESENTE_PENDENTE_GPS'].includes(existente.status)) {
      throw new BadRequestException('Você já registrou sua chegada neste posto hoje.');
    }

    const latPosto = posto.latitude ?? posto.cliente?.latitude ?? null;
    const lngPosto = posto.longitude ?? posto.cliente?.longitude ?? null;
    const raio = posto.raio_cerca_metros ?? posto.cliente?.raio_cerca_metros ?? 200;

    let distanciaMetros: number | null = null;
    let dentroDaCerca: boolean | null = null;

    const latUser = body.latitude !== undefined && body.latitude !== null ? Number(body.latitude) : null;
    const lngUser = body.longitude !== undefined && body.longitude !== null ? Number(body.longitude) : null;

    if (latPosto !== null && lngPosto !== null && latUser !== null && lngUser !== null && Number.isFinite(latUser) && Number.isFinite(lngUser)) {
      distanciaMetros = this.calcularDistanciaMetros(latUser, lngUser, latPosto, lngPosto);
      dentroDaCerca = distanciaMetros <= raio;
    }

    // Avalia pontualidade em relação ao horario_entrada do posto
    const entradaMin = this.parseTimeToMinutes(posto.horario_entrada);
    const tolerancia = posto.tolerancia_minutos ?? 15;
    let atrasado = false;
    if (entradaMin !== null) {
      if (now.totalMinutes < entradaMin - config.janela_checkin_antes_min) {
        throw new BadRequestException(
          `Check-in libera a partir de ${config.janela_checkin_antes_min} minutos antes do horário de entrada (${posto.horario_entrada}).`,
        );
      }
      atrasado = now.totalMinutes > entradaMin + tolerancia;
    }

    const tinhaAtrasoAvisado = existente?.status === 'ATRASO_INFORMADO';
    const statusFinal = dentroDaCerca === false ? 'PRESENTE_PENDENTE_GPS' : 'PRESENTE';

    const presenca = await this.prisma.presencaPosto.upsert({
      where: { posto_id_data_ref: { posto_id: posto.id, data_ref: now.data_ref } },
      update: {
        colab_presente_id: colabId,
        horario_previsto: posto.horario_entrada || existente?.horario_previsto || null,
        horario_checkin: new Date(),
        status: statusFinal,
        origem: 'APP_CLUBE',
        latitude_checkin: latUser,
        longitude_checkin: lngUser,
        precisao_gps: body.precisao_gps ? Number(body.precisao_gps) : null,
        distancia_metros: distanciaMetros,
        dentro_da_cerca: dentroDaCerca,
        observacao: body.observacao || existente?.observacao || null,
      },
      create: {
        data: this.parseDataRefToDate(now.data_ref),
        data_ref: now.data_ref,
        posto_id: posto.id,
        cliente_id: posto.cliente_id,
        colab_previsto_id: colabId,
        colab_presente_id: colabId,
        horario_previsto: posto.horario_entrada || null,
        horario_checkin: new Date(),
        status: statusFinal,
        origem: 'APP_CLUBE',
        latitude_checkin: latUser,
        longitude_checkin: lngUser,
        precisao_gps: body.precisao_gps ? Number(body.precisao_gps) : null,
        distancia_metros: distanciaMetros,
        dentro_da_cerca: dentroDaCerca,
        observacao: body.observacao || null,
      },
    });

    // Pontuação automática: se dentro da cerca (ou posto ainda sem GPS cadastrado), pontua imediatamente
    let lancamento: any = null;
    if (statusFinal === 'PRESENTE') {
      const regraCodigo = !atrasado ? 'CHECKIN_NO_HORARIO' : tinhaAtrasoAvisado ? 'CHECKIN_ATRASO_AVISADO' : null;
      if (regraCodigo) {
        lancamento = await this.registrarLancamentoPonto({
          colabId,
          regraCodigo,
          referenciaData: now.data_ref,
          descricaoExtra: `${posto.cliente?.nome_razao || ''} (${posto.codigo})`,
          origemId: presenca.id,
          evitarDuplicadoPorOrigem: true,
        });
      }
    }

    return {
      presenca,
      pontos_ganhos: lancamento?.pontos || 0,
      dentro_da_cerca: dentroDaCerca,
      distancia_metros: distanciaMetros,
      raio_cerca_metros: raio,
      mensagem:
        statusFinal === 'PRESENTE_PENDENTE_GPS'
          ? `Chegada registrada a ${distanciaMetros}m do posto (raio permitido: ${raio}m). Aguardando validação rápida do supervisor para liberar os pontos.`
          : lancamento
            ? `Chegada confirmada no posto! Você ganhou +${lancamento.pontos} pontos.`
            : 'Chegada confirmada no posto!',
    };
  }

  async avisarAtraso(colabId: string, body: { posto_id?: string; previsao_chegada: string; motivo: string }) {
    if (!body.previsao_chegada || !body.motivo) {
      throw new BadRequestException('Informe a previsão de chegada e o motivo do atraso.');
    }

    const posto = await this.resolvePostoDoColab(colabId, body.posto_id);
    const colab = await this.prisma.dBColab.findUnique({ where: { id: colabId } });
    const now = this.getBrazilNowParts();

    const ocorrencia = await this.prisma.fluxoCorretivo.create({
      data: {
        colab_id: colabId,
        tipo: 'Atraso',
        data: new Date(),
        observacao: `[Clube AlpiSerra] Previsão de chegada: ${body.previsao_chegada}. Motivo: ${body.motivo}`,
        origem: 'APP_CLUBE',
        origem_informacao: 'Colaborador (Clube AlpiSerra)',
      },
    });

    const presenca = await this.prisma.presencaPosto.upsert({
      where: { posto_id_data_ref: { posto_id: posto.id, data_ref: now.data_ref } },
      update: {
        status: 'ATRASO_INFORMADO',
        origem: 'APP_CLUBE',
        observacao: `Previsão: ${body.previsao_chegada} | ${body.motivo}`,
        ocorrencia_id: ocorrencia.id,
      },
      create: {
        data: this.parseDataRefToDate(now.data_ref),
        data_ref: now.data_ref,
        posto_id: posto.id,
        cliente_id: posto.cliente_id,
        colab_previsto_id: colabId,
        horario_previsto: posto.horario_entrada || null,
        status: 'ATRASO_INFORMADO',
        origem: 'APP_CLUBE',
        observacao: `Previsão: ${body.previsao_chegada} | ${body.motivo}`,
        ocorrencia_id: ocorrencia.id,
      },
    });

    const lancamento = await this.registrarLancamentoPonto({
      colabId,
      regraCodigo: 'AVISO_ATRASO',
      referenciaData: now.data_ref,
      descricaoExtra: `Previsão ${body.previsao_chegada}`,
      origemId: `atraso-${presenca.id}`,
      evitarDuplicadoPorOrigem: true,
    });

    try {
      const msg = `⏰ *Aviso de Atraso (Clube AlpiSerra)*\nColaborador: *${colab?.nome}*\nCliente/Posto: *${posto.cliente?.nome_razao}* (${posto.codigo})\nPrevisão de chegada: *${body.previsao_chegada}*\nMotivo: ${body.motivo}`;
      await this.whatsappService.notifyGestores(posto.id, msg);
    } catch (e: any) {
      this.logger.warn(`Falha ao notificar gestores via WhatsApp sobre atraso: ${e.message}`);
    }

    return {
      presenca,
      ocorrencia_id: ocorrencia.id,
      pontos_ganhos: lancamento?.pontos || 0,
      mensagem: `Atraso informado com sucesso à supervisão!${lancamento?.pontos ? ` (+${lancamento.pontos} pts por avisar antecipadamente)` : ''}`,
    };
  }

  async avisarAusencia(colabId: string, body: { posto_id?: string; data_ausencia: string; motivo: string }) {
    if (!body.data_ausencia || !/^\d{4}-\d{2}-\d{2}$/.test(body.data_ausencia)) {
      throw new BadRequestException('Informe a data da ausência no formato AAAA-MM-DD.');
    }
    if (!body.motivo || !body.motivo.trim()) {
      throw new BadRequestException('Informe o motivo da ausência.');
    }

    const posto = await this.resolvePostoDoColab(colabId, body.posto_id);
    const colab = await this.prisma.dBColab.findUnique({ where: { id: colabId } });
    const config = await this.getOrCreateConfig();
    const now = this.getBrazilNowParts();

    const diasAntecedencia = this.diffDays(now.data_ref, body.data_ausencia);
    if (diasAntecedencia < 0) {
      throw new BadRequestException('Não é possível avisar ausência para uma data passada.');
    }

    const isentaPerda = diasAntecedencia >= config.antecedencia_ausencia_sem_perda;

    const ocorrencia = await this.prisma.fluxoCorretivo.create({
      data: {
        colab_id: colabId,
        tipo: 'Falta',
        data: this.parseDataRefToDate(body.data_ausencia),
        motivo_falta: body.motivo.trim(),
        observacao: `[Clube AlpiSerra] Aviso com ${diasAntecedencia} dia(s) de antecedência. ${isentaPerda ? 'Isento de perda de pontos (regra 7+ dias).' : 'Aviso com menos de 7 dias.'}`,
        origem: 'APP_CLUBE',
        origem_informacao: 'Colaborador (Clube AlpiSerra)',
        aviso_previo_dias: diasAntecedencia,
        isenta_perda_pontos: isentaPerda,
      },
    });

    const presenca = await this.prisma.presencaPosto.upsert({
      where: { posto_id_data_ref: { posto_id: posto.id, data_ref: body.data_ausencia } },
      update: {
        status: 'FALTA_AVISADA',
        origem: 'APP_CLUBE',
        observacao: `Aviso com ${diasAntecedencia}d antecedência | ${body.motivo.trim()}`,
        ocorrencia_id: ocorrencia.id,
      },
      create: {
        data: this.parseDataRefToDate(body.data_ausencia),
        data_ref: body.data_ausencia,
        posto_id: posto.id,
        cliente_id: posto.cliente_id,
        colab_previsto_id: colabId,
        horario_previsto: posto.horario_entrada || null,
        status: 'FALTA_AVISADA',
        origem: 'APP_CLUBE',
        observacao: `Aviso com ${diasAntecedencia}d antecedência | ${body.motivo.trim()}`,
        ocorrencia_id: ocorrencia.id,
      },
    });

    if (isentaPerda) {
      await this.registrarLancamentoPonto({
        colabId,
        regraCodigo: 'AVISO_AUSENCIA_7_DIAS',
        referenciaData: body.data_ausencia,
        descricaoExtra: `Avisada com ${diasAntecedencia} dias de antecedência`,
        origemId: ocorrencia.id,
        evitarDuplicadoPorOrigem: true,
      });
    }

    try {
      const msg = `📅 *Aviso de Ausência (Clube AlpiSerra)*\nColaborador: *${colab?.nome}*\nCliente/Posto: *${posto.cliente?.nome_razao}* (${posto.codigo})\nData: *${body.data_ausencia.split('-').reverse().join('/')}* (${diasAntecedencia}d de antecedência)\nMotivo: ${body.motivo.trim()}`;
      await this.whatsappService.notifyGestores(posto.id, msg);
    } catch (e: any) {
      this.logger.warn(`Falha ao notificar gestores via WhatsApp sobre ausência: ${e.message}`);
    }

    return {
      presenca,
      ocorrencia_id: ocorrencia.id,
      dias_antecedencia: diasAntecedencia,
      isenta_perda_pontos: isentaPerda,
      mensagem: isentaPerda
        ? `Ausência registrada com ${diasAntecedencia} dias de antecedência. A falta foi apontada para cobertura, mas você NÃO perdeu pontos!`
        : `Ausência registrada e enviada à supervisão para cobertura (aviso com ${diasAntecedencia} dia(s) de antecedência — menos de ${config.antecedencia_ausencia_sem_perda} dias). Caso tenha atestado/justificativa, envie ao RH.`,
    };
  }

  async getExtratoPontos(colabId: string, anoParam?: number) {
    const now = this.getBrazilNowParts();
    const ano = anoParam || now.year;
    const config = await this.getOrCreateConfig();

    const lancamentos = await this.prisma.lancamentoPonto.findMany({
      where: { colab_id: colabId, ano },
      orderBy: { criado_em: 'desc' },
    });

    const porBimestre: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
    let totalAnual = 0;
    for (const l of lancamentos) {
      porBimestre[l.bimestre] = (porBimestre[l.bimestre] || 0) + l.pontos;
      totalAnual += l.pontos;
    }

    const premiacoes = await this.prisma.premiacaoCiclo.findMany({
      where: { colab_id: colabId },
      orderBy: { anunciado_em: 'desc' },
    });

    return {
      ano,
      bimestre_atual: now.bimestre,
      meta_bimestre: config.meta_pontos_bimestre,
      total_anual: totalAnual,
      bimestre_atual_pontos: porBimestre[now.bimestre] || 0,
      por_bimestre: porBimestre,
      premiacoes,
      lancamentos,
    };
  }

  async getVouchersColab(colabId: string) {
    return this.prisma.voucherFolga.findMany({
      where: { colab_id: colabId },
      orderBy: { emitido_em: 'desc' },
    });
  }

  async solicitarFolgaVoucher(colabId: string, voucherId: string, body: { data_solicitada: string; observacao?: string }) {
    if (!body.data_solicitada || !/^\d{4}-\d{2}-\d{2}$/.test(body.data_solicitada)) {
      throw new BadRequestException('Informe a data desejada no formato AAAA-MM-DD.');
    }

    const voucher = await this.prisma.voucherFolga.findUnique({ where: { id: voucherId } });
    if (!voucher || voucher.colab_id !== colabId) {
      throw new NotFoundException('Voucher de folga não encontrado.');
    }
    if (voucher.status !== 'DISPONIVEL') {
      throw new BadRequestException(`Este voucher não está disponível para solicitação (status atual: ${voucher.status}).`);
    }

    const now = this.getBrazilNowParts();
    const dataAlvo = this.parseDataRefToDate(body.data_solicitada);
    if (dataAlvo > voucher.valido_ate) {
      throw new BadRequestException('A data escolhida ultrapassa a validade deste voucher.');
    }

    const diasAntecedencia = this.diffDays(now.data_ref, body.data_solicitada);
    if (diasAntecedencia < voucher.antecedencia_min_dias) {
      throw new BadRequestException(
        `Esta folga deve ser combinada com no mínimo ${voucher.antecedencia_min_dias} dias de antecedência.`,
      );
    }

    return this.prisma.voucherFolga.update({
      where: { id: voucherId },
      data: {
        data_solicitada: dataAlvo,
        observacao_colab: body.observacao || null,
        status: 'SOLICITADA',
      },
    });
  }

  async getComunicadosColab(colabId: string) {
    const alocacoes = await this.prisma.alocacao.findMany({
      where: { colab_id: colabId },
      include: { posto: true },
    });
    const clienteIds = [...new Set(alocacoes.map((a) => a.posto?.cliente_id).filter(Boolean) as string[])];

    const comunicados = await this.prisma.comunicadoClube.findMany({
      where: {
        ativo: true,
        OR: [{ cliente_id: null }, ...(clienteIds.length > 0 ? [{ cliente_id: { in: clienteIds } }] : [])],
      },
      orderBy: { publicado_em: 'desc' },
      take: 30,
    });

    const premiacoesRecentes = await this.prisma.premiacaoCiclo.findMany({
      include: { colab: { select: { id: true, nome: true } } },
      orderBy: { anunciado_em: 'desc' },
      take: 10,
    });

    return { comunicados, premiacoes_recentes: premiacoesRecentes };
  }

  // =========================================================================
  // INTEGRAÇÃO COM OCORRÊNCIAS & WHATSAPP (CANAL 2)
  // =========================================================================

  async sincronizarOcorrenciaComPresencaEPontos(params: {
    colabId: string;
    tipo: string;
    data: Date;
    origem: string;
    observacao?: string | null;
    ocorrenciaId?: string;
    isentaPerdaPontos?: boolean;
    documentoEntregue?: boolean;
  }) {
    try {
      const nowParts = this.getBrazilNowParts(params.data);
      const alocacao = await this.prisma.alocacao.findFirst({
        where: { colab_id: params.colabId },
        include: { posto: true },
      });

      const tipoNorm = (params.tipo || '').toLowerCase();
      const isFalta = tipoNorm.includes('falta') || tipoNorm.includes('ausência') || tipoNorm.includes('ausencia');
      const isAtraso = tipoNorm.includes('atraso');

      if (alocacao?.posto && (isFalta || isAtraso)) {
        await this.prisma.presencaPosto.upsert({
          where: { posto_id_data_ref: { posto_id: alocacao.posto.id, data_ref: nowParts.data_ref } },
          update: {
            status: isFalta ? 'FALTA_CONFIRMADA' : 'ATRASO_INFORMADO',
            origem: params.origem || 'SISTEMA',
            observacao: params.observacao || undefined,
            ocorrencia_id: params.ocorrenciaId || undefined,
          },
          create: {
            data: this.parseDataRefToDate(nowParts.data_ref),
            data_ref: nowParts.data_ref,
            posto_id: alocacao.posto.id,
            cliente_id: alocacao.posto.cliente_id,
            colab_previsto_id: params.colabId,
            horario_previsto: alocacao.posto.horario_entrada || null,
            status: isFalta ? 'FALTA_CONFIRMADA' : 'ATRASO_INFORMADO',
            origem: params.origem || 'SISTEMA',
            observacao: params.observacao || null,
            ocorrencia_id: params.ocorrenciaId || null,
          },
        });
      }

      // Falta sem justificativa e sem aviso prévio de 7 dias perde pontos
      if (isFalta && !params.isentaPerdaPontos && !params.documentoEntregue) {
        await this.registrarLancamentoPonto({
          colabId: params.colabId,
          regraCodigo: 'FALTA_SEM_AVISO',
          referenciaData: nowParts.data_ref,
          descricaoExtra: params.observacao ? params.observacao.slice(0, 80) : undefined,
          origemId: params.ocorrenciaId || `falta-${params.colabId}-${nowParts.data_ref}`,
          evitarDuplicadoPorOrigem: true,
        });
      }
    } catch (e: any) {
      this.logger.warn(`Erro ao sincronizar ocorrência com presença/pontos: ${e.message}`);
    }
  }

  // =========================================================================
  // PAINEL ADMINISTRATIVO (CONFIG, TESTE->OFICIAL, PRESENÇA AO VIVO, RANKING, VOUCHERS)
  // =========================================================================

  async getAdminResumo() {
    const config = await this.getOrCreateConfig();
    const now = this.getBrazilNowParts();

    const [totalAtivos, cadastradosClube, inscritosCampanha30, vouchersPendentes, presencasHoje] = await Promise.all([
      this.prisma.dBColab.count({
        where: { OR: [{ status_cadastro: 'Ativo' }, { status_cadastro: 'ativo' }, { status_cadastro: null }] },
      }),
      this.prisma.dBColab.count({ where: { clube_ativo: true } }),
      this.prisma.dBColab.count({ where: { clube_numero_inscricao: { not: null } } }),
      this.prisma.voucherFolga.count({ where: { status: 'SOLICITADA' } }),
      this.prisma.presencaPosto.findMany({ where: { data_ref: now.data_ref } }),
    ]);

    return {
      config,
      modo_teste: !config.campanha_30_ativa,
      total_colabs_ativos: totalAtivos,
      cadastrados_clube: cadastradosClube,
      inscritos_campanha_30: inscritosCampanha30,
      vagas_restantes_30: Math.max(0, config.campanha_30_limite - inscritosCampanha30),
      vouchers_aguardando_aprovacao: vouchersPendentes,
      hoje: {
        data_ref: now.data_ref,
        presentes: presencasHoje.filter((p) => p.status === 'PRESENTE' || p.status === 'COBERTO_SUBSTITUTO').length,
        pendentes_gps: presencasHoje.filter((p) => p.status === 'PRESENTE_PENDENTE_GPS').length,
        atrasos: presencasHoje.filter((p) => p.status === 'ATRASO_INFORMADO').length,
        faltas: presencasHoje.filter((p) => p.status === 'FALTA_CONFIRMADA' || p.status === 'FALTA_AVISADA').length,
      },
    };
  }

  async updateConfig(data: any) {
    await this.getOrCreateConfig();
    return this.prisma.configuracaoClube.update({
      where: { id: 'default' },
      data: {
        campanha_30_ativa: data.campanha_30_ativa !== undefined ? Boolean(data.campanha_30_ativa) : undefined,
        campanha_30_limite: data.campanha_30_limite !== undefined ? Number(data.campanha_30_limite) : undefined,
        campanha_30_validade_meses: data.campanha_30_validade_meses !== undefined ? Number(data.campanha_30_validade_meses) : undefined,
        campanha_30_antecedencia_dias:
          data.campanha_30_antecedencia_dias !== undefined ? Number(data.campanha_30_antecedencia_dias) : undefined,
        meta_pontos_bimestre: data.meta_pontos_bimestre !== undefined ? Number(data.meta_pontos_bimestre) : undefined,
        antecedencia_ausencia_sem_perda:
          data.antecedencia_ausencia_sem_perda !== undefined ? Number(data.antecedencia_ausencia_sem_perda) : undefined,
        janela_checkin_antes_min: data.janela_checkin_antes_min !== undefined ? Number(data.janela_checkin_antes_min) : undefined,
        janela_checkin_depois_min: data.janela_checkin_depois_min !== undefined ? Number(data.janela_checkin_depois_min) : undefined,
      },
    });
  }

  async resetarDadosDeTeste() {
    const config = await this.getOrCreateConfig();
    if (config.campanha_30_ativa) {
      throw new ForbiddenException(
        'Não é permitido resetar dados de teste com a campanha oficial dos 30 primeiros ATIVA. Desative primeiro se realmente necessário.',
      );
    }

    await this.prisma.$transaction([
      this.prisma.lancamentoPonto.deleteMany({}),
      this.prisma.voucherFolga.deleteMany({}),
      this.prisma.premiacaoCiclo.deleteMany({}),
      this.prisma.presencaPosto.deleteMany({}),
      this.prisma.dBColab.updateMany({
        data: {
          clube_senha_hash: null,
          clube_ativo: false,
          clube_cadastrado_em: null,
          clube_numero_inscricao: null,
          clube_aceite_termos_em: null,
        },
      }),
    ]);

    return {
      ok: true,
      mensagem: 'Dados de teste do Clube AlpiSerra limpos com sucesso. Pronto para ativar a campanha oficial dos 30 primeiros!',
    };
  }

  async getRegras() {
    return this.prisma.regraPontuacao.findMany({ orderBy: { codigo: 'asc' } });
  }

  async upsertRegra(codigo: string, data: { titulo?: string; descricao?: string; pontos?: number; ativo?: boolean }) {
    return this.prisma.regraPontuacao.upsert({
      where: { codigo },
      update: {
        titulo: data.titulo,
        descricao: data.descricao,
        pontos: data.pontos !== undefined ? Number(data.pontos) : undefined,
        ativo: data.ativo !== undefined ? Boolean(data.ativo) : undefined,
      },
      create: {
        codigo,
        titulo: data.titulo || codigo,
        descricao: data.descricao || null,
        pontos: Number(data.pontos || 0),
        ativo: data.ativo !== undefined ? Boolean(data.ativo) : true,
      },
    });
  }

  async getPainelPresenca(dataRefParam?: string) {
    const now = this.getBrazilNowParts();
    const dataRef = dataRefParam && /^\d{4}-\d{2}-\d{2}$/.test(dataRefParam) ? dataRefParam : now.data_ref;
    const isHoje = dataRef === now.data_ref;
    const dataAlvo = this.parseDataRefToDate(dataRef);
    const diaSemanaAlvo = this.getBrazilNowParts(dataAlvo).diaSemana;

    const [postos, presencasSalvas, afastamentosAtivos, feriasAtivas] = await Promise.all([
      this.prisma.postoDeTrabalho.findMany({
        where: {
          status: { not: 'Inativo' },
          cliente: { status: 'Ativo' },
        },
        include: {
          cliente: true,
          alocacoes: { include: { colab: true } },
        },
      }),
      this.prisma.presencaPosto.findMany({
        where: { data_ref: dataRef },
        include: {
          colab_previsto: { select: { id: true, nome: true, telefone_principal: true } },
          colab_presente: { select: { id: true, nome: true, telefone_principal: true } },
        },
      }),
      this.prisma.afastamento.findMany({
        where: {
          data_inicio: { lte: dataAlvo },
          data_retorno_prevista: { gte: dataAlvo },
        },
      }),
      this.prisma.avisoFerias.findMany({
        where: {
          data_inicio: { lte: dataAlvo },
          data_fim: { gte: dataAlvo },
          status: { not: 'CANCELADO' },
        },
        include: { substituicoes: { where: { ativa: true } } },
      }),
    ]);

    const presencaByPosto = new Map(presencasSalvas.map((p) => [p.posto_id, p]));
    const afastadosSet = new Set(afastamentosAtivos.map((a) => a.colab_id));
    const feriasByColab = new Map(feriasAtivas.map((f) => [f.colab_id, f]));

    const itens = postos
      .filter((posto) => {
        // Se dias_semana foi configurado e o dia não está incluído, oculta (não opera hoje)
        if (posto.dias_semana) {
          const dias = posto.dias_semana.split(',').map((d) => d.trim().toUpperCase());
          if (dias.length > 0 && !dias.includes(diaSemanaAlvo)) {
            return false;
          }
        }
        return true;
      })
      .map((posto) => {
        const salvo = presencaByPosto.get(posto.id);
        const titular = posto.alocacoes?.[0]?.colab || null;

        let status = salvo?.status || 'AGUARDANDO';
        const emAfastamento = titular ? afastadosSet.has(titular.id) : false;
        const ferias = titular ? feriasByColab.get(titular.id) : null;

        if (!salvo) {
          if (emAfastamento || ferias) {
            status = 'FOLGA_OU_FERIAS';
          } else if (isHoje && posto.horario_entrada) {
            const entradaMin = this.parseTimeToMinutes(posto.horario_entrada);
            const tol = posto.tolerancia_minutos ?? 15;
            if (entradaMin !== null && now.totalMinutes > entradaMin + tol) {
              status = 'SEM_CONFIRMACAO';
            }
          }
        }

        return {
          presenca_id: salvo?.id || null,
          data_ref: dataRef,
          posto_id: posto.id,
          posto_codigo: posto.codigo,
          funcao: posto.funcao || '-',
          tipo_escala: posto.tipo_escala,
          horario_entrada: posto.horario_entrada,
          horario_saida: posto.horario_saida,
          tolerancia_minutos: posto.tolerancia_minutos ?? 15,
          cliente_id: posto.cliente_id,
          cliente_nome: posto.cliente?.nome_razao || 'Cliente',
          supervisor: posto.cliente?.supervisor || null,
          colab_previsto: salvo?.colab_previsto || (titular ? { id: titular.id, nome: titular.nome, telefone_principal: titular.telefone_principal } : null),
          colab_presente: salvo?.colab_presente || null,
          status,
          origem: salvo?.origem || 'SISTEMA',
          horario_checkin: salvo?.horario_checkin || null,
          distancia_metros: salvo?.distancia_metros ?? null,
          dentro_da_cerca: salvo?.dentro_da_cerca ?? null,
          observacao: salvo?.observacao || null,
        };
      });

    // Ordena por prioridade operacional (ausências/sem confirmação primeiro!)
    const prioridade: Record<string, number> = {
      FALTA_CONFIRMADA: 1,
      SEM_CONFIRMACAO: 2,
      FALTA_AVISADA: 3,
      PRESENTE_PENDENTE_GPS: 4,
      ATRASO_INFORMADO: 5,
      AGUARDANDO: 6,
      COBERTO_SUBSTITUTO: 7,
      PRESENTE: 8,
      FOLGA_OU_FERIAS: 9,
    };
    itens.sort((a, b) => (prioridade[a.status] || 99) - (prioridade[b.status] || 99));

    return {
      data_ref: dataRef,
      dia_semana: diaSemanaAlvo,
      resumo: {
        total: itens.length,
        ausentes_ou_sem_confirmacao: itens.filter((i) => ['FALTA_CONFIRMADA', 'SEM_CONFIRMACAO', 'FALTA_AVISADA'].includes(i.status)).length,
        pendentes_gps: itens.filter((i) => i.status === 'PRESENTE_PENDENTE_GPS').length,
        atrasos: itens.filter((i) => i.status === 'ATRASO_INFORMADO').length,
        aguardando: itens.filter((i) => i.status === 'AGUARDANDO').length,
        presentes: itens.filter((i) => ['PRESENTE', 'COBERTO_SUBSTITUTO'].includes(i.status)).length,
      },
      itens,
    };
  }

  async validarPresencaManual(
    userNome: string,
    body: {
      posto_id: string;
      data_ref?: string;
      status: string;
      colab_presente_id?: string;
      observacao?: string;
      creditar_pontos?: boolean;
    },
  ) {
    const posto = await this.prisma.postoDeTrabalho.findUnique({
      where: { id: body.posto_id },
      include: { cliente: true, alocacoes: true },
    });
    if (!posto) throw new NotFoundException('Posto não encontrado.');

    const now = this.getBrazilNowParts();
    const dataRef = body.data_ref || now.data_ref;
    const titularId = posto.alocacoes?.[0]?.colab_id || null;
    const presenteId = body.colab_presente_id || titularId;

    const presenca = await this.prisma.presencaPosto.upsert({
      where: { posto_id_data_ref: { posto_id: posto.id, data_ref: dataRef } },
      update: {
        status: body.status,
        colab_presente_id: ['PRESENTE', 'COBERTO_SUBSTITUTO'].includes(body.status) ? presenteId : undefined,
        origem: 'MANUAL',
        validado_por: userNome,
        observacao: body.observacao || undefined,
      },
      create: {
        data: this.parseDataRefToDate(dataRef),
        data_ref: dataRef,
        posto_id: posto.id,
        cliente_id: posto.cliente_id,
        colab_previsto_id: titularId,
        colab_presente_id: ['PRESENTE', 'COBERTO_SUBSTITUTO'].includes(body.status) ? presenteId : null,
        horario_previsto: posto.horario_entrada || null,
        horario_checkin: ['PRESENTE', 'COBERTO_SUBSTITUTO'].includes(body.status) ? new Date() : null,
        status: body.status,
        origem: 'MANUAL',
        validado_por: userNome,
        observacao: body.observacao || null,
      },
    });

    if (body.creditar_pontos && presenteId && ['PRESENTE', 'COBERTO_SUBSTITUTO'].includes(body.status)) {
      await this.registrarLancamentoPonto({
        colabId: presenteId,
        regraCodigo: 'CHECKIN_NO_HORARIO',
        referenciaData: dataRef,
        descricaoExtra: `Validado por ${userNome}`,
        origemId: presenca.id,
        evitarDuplicadoPorOrigem: true,
      });
    }

    return presenca;
  }

  async getRanking(anoParam?: number, bimestreParam?: number) {
    const now = this.getBrazilNowParts();
    const ano = anoParam || now.year;
    const bimestre = bimestreParam || now.bimestre;
    const config = await this.getOrCreateConfig();

    const lancamentos = await this.prisma.lancamentoPonto.findMany({
      where: { ano },
      include: {
        colab: {
          select: {
            id: true,
            nome: true,
            categoria_cargo: true,
            clube_numero_inscricao: true,
            alocacoes: { include: { posto: { include: { cliente: { select: { nome_razao: true } } } } } },
          },
        },
      },
    });

    const mapa = new Map<
      string,
      {
        colab_id: string;
        nome: string;
        cargo: string | null;
        cliente: string;
        pontos_bimestre: number;
        pontos_ano: number;
        qtd_checkins_bimestre: number;
        qtd_faltas_bimestre: number;
      }
    >();

    for (const l of lancamentos) {
      if (!l.colab) continue;
      let row = mapa.get(l.colab_id);
      if (!row) {
        row = {
          colab_id: l.colab_id,
          nome: l.colab.nome,
          cargo: l.colab.categoria_cargo,
          cliente: l.colab.alocacoes?.[0]?.posto?.cliente?.nome_razao || '-',
          pontos_bimestre: 0,
          pontos_ano: 0,
          qtd_checkins_bimestre: 0,
          qtd_faltas_bimestre: 0,
        };
        mapa.set(l.colab_id, row);
      }
      row.pontos_ano += l.pontos;
      if (l.bimestre === bimestre) {
        row.pontos_bimestre += l.pontos;
        if (l.regra_codigo.startsWith('CHECKIN')) row.qtd_checkins_bimestre += 1;
        if (l.regra_codigo === 'FALTA_SEM_AVISO') row.qtd_faltas_bimestre += 1;
      }
    }

    const rankingBimestre = [...mapa.values()].sort(
      (a, b) => b.pontos_bimestre - a.pontos_bimestre || b.qtd_checkins_bimestre - a.qtd_checkins_bimestre,
    );
    const rankingAnual = [...mapa.values()].sort((a, b) => b.pontos_ano - a.pontos_ano);

    return {
      ano,
      bimestre,
      meta_bimestre: config.meta_pontos_bimestre,
      ranking_bimestre: rankingBimestre,
      ranking_anual: rankingAnual,
    };
  }

  async anunciarPremiacao(body: {
    tipo: 'BIMESTRAL' | 'ANUAL';
    periodo: string; // ex: "2027-B1" ou "2027"
    colab_id: string;
    pontuacao_final: number;
    brinde_ou_premio?: string;
    publicar_comunicado?: boolean;
    observacao?: string;
  }) {
    const colab = await this.prisma.dBColab.findUnique({ where: { id: body.colab_id } });
    if (!colab) throw new NotFoundException('Colaborador não encontrado.');

    const now = this.getBrazilNowParts();
    const regraBonus = await this.prisma.regraPontuacao.findUnique({ where: { codigo: 'PREMIO_BIMESTRE_BONUS' } });
    const bonusAnual = body.tipo === 'BIMESTRAL' && regraBonus?.ativo ? regraBonus.pontos : 0;

    const premiacao = await this.prisma.premiacaoCiclo.create({
      data: {
        tipo: body.tipo,
        periodo: body.periodo,
        colab_id: body.colab_id,
        pontuacao_final: Number(body.pontuacao_final || 0),
        bonus_anual_aplicado: bonusAnual,
        brinde_ou_premio: body.brinde_ou_premio || (body.tipo === 'BIMESTRAL' ? '1 Dia de Folga no Mês Subsequente' : 'Brinde de Fim de Ano'),
        observacao: body.observacao || null,
      },
    });

    let voucher: any = null;
    if (body.tipo === 'BIMESTRAL') {
      // Gera voucher de folga para uso no mês subsequente (validade de 45 dias, antecedência mínima de 5 dias)
      const validoAte = new Date();
      validoAte.setDate(validoAte.getDate() + 45);
      voucher = await this.prisma.voucherFolga.create({
        data: {
          colab_id: body.colab_id,
          tipo: 'FUNCIONARIO_BIMESTRE',
          periodo_referencia: body.periodo,
          valido_ate: validoAte,
          antecedencia_min_dias: 5,
          status: 'DISPONIVEL',
        },
      });

      if (bonusAnual > 0) {
        await this.registrarLancamentoPonto({
          colabId: body.colab_id,
          regraCodigo: 'PREMIO_BIMESTRE_BONUS',
          referenciaData: now.data_ref,
          descricaoExtra: `Premiação ${body.periodo}`,
          origemId: premiacao.id,
          evitarDuplicadoPorOrigem: true,
        });
      }
    }

    if (body.publicar_comunicado !== false) {
      const titulo =
        body.tipo === 'BIMESTRAL'
          ? `🏆 Funcionário do Bimestre (${body.periodo}): ${colab.nome}!`
          : `🌟 Funcionário do Ano (${body.periodo}): ${colab.nome}!`;
      const mensagem =
        body.tipo === 'BIMESTRAL'
          ? `Parabéns, ${colab.nome}! Pelo destaque em pontualidade e compromisso no Clube AlpiSerra, você conquistou 1 dia de folga no próximo mês e +${bonusAnual} pontos bônus para o prêmio do ano!`
          : `Parabéns, ${colab.nome}! Você é o grande destaque do Clube AlpiSerra em ${body.periodo} e ganhou ${premiacao.brinde_ou_premio}!`;

      await this.prisma.comunicadoClube.create({
        data: {
          titulo,
          mensagem,
          categoria: 'PREMIACAO',
          ativo: true,
        },
      });
    }

    return { premiacao, voucher };
  }

  async listarVouchersAdmin(status?: string) {
    return this.prisma.voucherFolga.findMany({
      where: status ? { status } : undefined,
      include: {
        colab: {
          select: {
            id: true,
            nome: true,
            cpf: true,
            alocacoes: { include: { posto: { include: { cliente: { select: { nome_razao: true } } } } } },
          },
        },
      },
      orderBy: { atualizado_em: 'desc' },
    });
  }

  async atualizarVoucherAdmin(id: string, body: { status: string; observacao_rh?: string }) {
    return this.prisma.voucherFolga.update({
      where: { id },
      data: {
        status: body.status,
        observacao_rh: body.observacao_rh !== undefined ? body.observacao_rh : undefined,
      },
    });
  }

  async listarComunicadosAdmin() {
    return this.prisma.comunicadoClube.findMany({
      include: { cliente: { select: { id: true, nome_razao: true } } },
      orderBy: { publicado_em: 'desc' },
    });
  }

  async criarComunicadoAdmin(body: {
    titulo: string;
    mensagem: string;
    categoria?: string;
    cliente_id?: string | null;
    imagem_url?: string | null;
  }) {
    if (!body.titulo || !body.mensagem) {
      throw new BadRequestException('Informe título e mensagem do comunicado.');
    }
    return this.prisma.comunicadoClube.create({
      data: {
        titulo: body.titulo.trim(),
        mensagem: body.mensagem.trim(),
        categoria: body.categoria || 'AVISO',
        cliente_id: body.cliente_id || null,
        imagem_url: body.imagem_url || null,
        ativo: true,
      },
    });
  }

  async removerComunicadoAdmin(id: string) {
    return this.prisma.comunicadoClube.delete({ where: { id } });
  }
}
