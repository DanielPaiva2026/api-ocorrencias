import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

@Injectable()
export class ClubeGuard implements CanActivate {
  constructor(private readonly jwtService: JwtService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const authHeader: string | undefined = request.headers?.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Token do Clube AlpiSerra ausente.');
    }

    const token = authHeader.slice(7).trim();
    try {
      const payload = await this.jwtService.verifyAsync(token, {
        secret: process.env.JWT_SECRET || 'super-secret-key',
      });
      if (payload?.role !== 'COLAB_CLUBE' || !payload?.sub) {
        throw new UnauthorizedException('Token inválido para o Clube AlpiSerra.');
      }
      request.colab = {
        id: payload.sub,
        cpf: payload.cpf,
        nome: payload.nome,
      };
      return true;
    } catch {
      throw new UnauthorizedException('Sessão expirada ou inválida. Faça login novamente.');
    }
  }
}
