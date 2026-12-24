import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ClubeService } from './clube.service';
import { ClubeGuard } from './clube.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

@Controller('clube')
export class ClubeController {
  constructor(private readonly clubeService: ClubeService) {}

  // =========================================================================
  // AUTH DO COLABORADOR (PÚBLICO)
  // =========================================================================

  @Post('auth/verificar-cpf')
  verificarCpf(@Body('cpf') cpf: string) {
    return this.clubeService.verificarCpf(cpf);
  }

  @Post('auth/primeiro-acesso')
  primeiroAcesso(@Body() body: { cpf: string; senha: string; aceite_termos: boolean }) {
    return this.clubeService.primeiroAcesso(body.cpf, body.senha, body.aceite_termos);
  }

  @Post('auth/login')
  login(@Body() body: { cpf: string; senha: string }) {
    return this.clubeService.loginColab(body.cpf, body.senha);
  }

  // =========================================================================
  // APP DO COLABORADOR (PROTEGIDO POR ClubeGuard)
  // =========================================================================

  @UseGuards(ClubeGuard)
  @Get('me')
  getPerfil(@Request() req: any) {
    return this.clubeService.getPerfilColab(req.colab.id);
  }

  @UseGuards(ClubeGuard)
  @Post('checkin')
  checkin(@Request() req: any, @Body() body: any) {
    return this.clubeService.realizarCheckin(req.colab.id, body);
  }

  @UseGuards(ClubeGuard)
  @Post('avisar-atraso')
  avisarAtraso(@Request() req: any, @Body() body: any) {
    return this.clubeService.avisarAtraso(req.colab.id, body);
  }

  @UseGuards(ClubeGuard)
  @Post('avisar-ausencia')
  avisarAusencia(@Request() req: any, @Body() body: any) {
    return this.clubeService.avisarAusencia(req.colab.id, body);
  }

  @UseGuards(ClubeGuard)
  @Get('pontos')
  getPontos(@Request() req: any, @Query('ano') ano?: string) {
    return this.clubeService.getExtratoPontos(req.colab.id, ano ? Number(ano) : undefined);
  }

  @UseGuards(ClubeGuard)
  @Get('vouchers')
  getVouchers(@Request() req: any) {
    return this.clubeService.getVouchersColab(req.colab.id);
  }

  @UseGuards(ClubeGuard)
  @Post('vouchers/:id/solicitar')
  solicitarFolga(@Request() req: any, @Param('id') id: string, @Body() body: any) {
    return this.clubeService.solicitarFolgaVoucher(req.colab.id, id, body);
  }

  @UseGuards(ClubeGuard)
  @Get('comunicados')
  getComunicados(@Request() req: any) {
    return this.clubeService.getComunicadosColab(req.colab.id);
  }

  // =========================================================================
  // GESTÃO / DASHBOARD ADMIN (PROTEGIDO POR JwtAuthGuard)
  // =========================================================================

  @UseGuards(JwtAuthGuard)
  @Get('admin/resumo')
  getAdminResumo() {
    return this.clubeService.getAdminResumo();
  }

  @UseGuards(JwtAuthGuard)
  @Get('admin/config')
  getConfig() {
    return this.clubeService.getOrCreateConfig();
  }

  @UseGuards(JwtAuthGuard)
  @Patch('admin/config')
  updateConfig(@Request() req: any, @Body() body: any) {
    if (!['ADMIN', 'GERENCIA', 'RH'].includes(req.user?.role)) {
      throw new ForbiddenException('Sem permissão para alterar configurações do Clube.');
    }
    return this.clubeService.updateConfig(body);
  }

  @UseGuards(JwtAuthGuard)
  @Post('admin/resetar-testes')
  resetarTestes(@Request() req: any) {
    if (!['ADMIN', 'GERENCIA'].includes(req.user?.role)) {
      throw new ForbiddenException('Apenas Admin ou Gerência podem resetar dados de teste.');
    }
    return this.clubeService.resetarDadosDeTeste();
  }

  @UseGuards(JwtAuthGuard)
  @Get('admin/regras')
  getRegras() {
    return this.clubeService.getRegras();
  }

  @UseGuards(JwtAuthGuard)
  @Patch('admin/regras/:codigo')
  upsertRegra(@Request() req: any, @Param('codigo') codigo: string, @Body() body: any) {
    if (!['ADMIN', 'GERENCIA', 'RH'].includes(req.user?.role)) {
      throw new ForbiddenException('Sem permissão para alterar regras de pontuação.');
    }
    return this.clubeService.upsertRegra(codigo, body);
  }

  @UseGuards(JwtAuthGuard)
  @Get('admin/presenca')
  getPainelPresenca(@Query('data') data?: string) {
    return this.clubeService.getPainelPresenca(data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('admin/presenca/validar')
  validarPresenca(@Request() req: any, @Body() body: any) {
    return this.clubeService.validarPresencaManual(req.user?.email || 'Gestor', body);
  }

  @UseGuards(JwtAuthGuard)
  @Get('admin/ranking')
  getRanking(@Query('ano') ano?: string, @Query('bimestre') bimestre?: string) {
    return this.clubeService.getRanking(ano ? Number(ano) : undefined, bimestre ? Number(bimestre) : undefined);
  }

  @UseGuards(JwtAuthGuard)
  @Post('admin/premiacoes')
  anunciarPremiacao(@Request() req: any, @Body() body: any) {
    if (!['ADMIN', 'GERENCIA', 'RH'].includes(req.user?.role)) {
      throw new ForbiddenException('Sem permissão para anunciar premiações.');
    }
    return this.clubeService.anunciarPremiacao(body);
  }

  @UseGuards(JwtAuthGuard)
  @Get('admin/vouchers')
  listarVouchers(@Query('status') status?: string) {
    return this.clubeService.listarVouchersAdmin(status);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('admin/vouchers/:id')
  atualizarVoucher(@Request() req: any, @Param('id') id: string, @Body() body: any) {
    if (!['ADMIN', 'GERENCIA', 'RH', 'OPERACIONAL'].includes(req.user?.role)) {
      throw new ForbiddenException('Sem permissão para aprovar vouchers.');
    }
    return this.clubeService.atualizarVoucherAdmin(id, body);
  }

  @UseGuards(JwtAuthGuard)
  @Get('admin/comunicados')
  listarComunicados() {
    return this.clubeService.listarComunicadosAdmin();
  }

  @UseGuards(JwtAuthGuard)
  @Post('admin/comunicados')
  criarComunicado(@Body() body: any) {
    return this.clubeService.criarComunicadoAdmin(body);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('admin/comunicados/:id')
  removerComunicado(@Param('id') id: string) {
    return this.clubeService.removerComunicadoAdmin(id);
  }
}
